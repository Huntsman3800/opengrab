import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseM3U8, isDrmKey } from '../../src/lib/m3u8.js';
import { parseMPD, fillTemplate } from '../../src/lib/mpd.js';
import { parseXml } from '../../src/lib/xml.js';
import { parseToml } from '../../src/lib/toml.js';
import { buildName, parseSmartNaming, sanitizeSegment, DEFAULT_SMART_NAMING, cleanTitle } from '../../src/lib/naming.js';
import { classify, headerMap, filterReplayHeaders } from '../../src/lib/detect.js';
import { pickVariant, variantLabel, pickAudioTrack, pickSubtitles } from '../../src/lib/formats.js';
import { normalizeLang, toIso639_2, pickByLanguage } from '../../src/lib/languages.js';
import { parseIsoDuration } from '../../src/lib/util.js';

test('m3u8 master playlist', () => {
  const txt = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="en",NAME="English",DEFAULT=YES,URI="audio/en.m3u8"
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="fr",NAME="Français",URI="audio/fr.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",LANGUAGE="en",NAME="English",URI="subs/en.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2",AUDIO="aud",SUBTITLES="subs",FRAME-RATE=29.97
1080/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=854x480,CODECS="avc1.4d401e,mp4a.40.2",AUDIO="aud"
https://cdn.example.com/480/index.m3u8?token=abc
`;
  const p = parseM3U8(txt, 'https://ex.com/v/master.m3u8');
  assert.equal(p.type, 'master');
  assert.equal(p.variants.length, 2);
  assert.equal(p.variants[0].uri, 'https://ex.com/v/1080/index.m3u8');
  assert.deepEqual(p.variants[0].resolution, { width: 1920, height: 1080 });
  assert.equal(p.variants[0].codecs, 'avc1.640028,mp4a.40.2');
  assert.equal(p.variants[1].uri, 'https://cdn.example.com/480/index.m3u8?token=abc');
  assert.equal(p.media.length, 3);
  assert.equal(p.media[1].name, 'Français');
  assert.equal(p.media[0].default, true);
  assert.equal(p.media[2].uri, 'https://ex.com/v/subs/en.m3u8');
});

test('m3u8 media playlist with keys, byteranges and map', () => {
  const txt = `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:6
#EXT-X-MEDIA-SEQUENCE:10
#EXT-X-MAP:URI="init.mp4",BYTERANGE="720@0"
#EXT-X-KEY:METHOD=AES-128,URI="https://keys.ex.com/k1",IV=0x00000000000000000000000000000001
#EXTINF:6.006,
#EXT-X-BYTERANGE:1000@720
media.mp4
#EXTINF:5.5,
#EXT-X-BYTERANGE:2000
media.mp4
#EXT-X-KEY:METHOD=NONE
#EXT-X-DISCONTINUITY
#EXTINF:4,
seg3.m4s
#EXT-X-ENDLIST
`;
  const p = parseM3U8(txt, 'https://ex.com/a/b.m3u8');
  assert.equal(p.type, 'media');
  assert.equal(p.segments.length, 3);
  assert.equal(p.segments[0].seq, 10);
  assert.deepEqual(p.segments[0].byterange, { length: 1000, offset: 720 });
  assert.deepEqual(p.segments[1].byterange, { length: 2000, offset: 1720 });
  assert.equal(p.segments[0].key.method, 'AES-128');
  assert.equal(p.segments[2].key, null);
  assert.equal(p.segments[2].discontinuity, true);
  assert.equal(p.segments[0].map.uri, 'https://ex.com/a/init.mp4');
  assert.equal(p.container, 'fmp4');
  assert.equal(p.live, false);
  assert.equal(p.drm, false);
  assert.ok(Math.abs(p.totalDuration - 15.506) < 1e-6);
});

test('m3u8 DRM detection', () => {
  assert.equal(isDrmKey({ method: 'SAMPLE-AES', uri: 'skd://abc', keyformat: 'com.apple.streamingkeydelivery' }), true);
  assert.equal(isDrmKey({ method: 'SAMPLE-AES-CTR', uri: 'data:...', keyformat: 'urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed' }), true);
  assert.equal(isDrmKey({ method: 'AES-128', uri: 'https://k', keyformat: '' }), false);
  assert.equal(isDrmKey({ method: 'SAMPLE-AES', uri: 'https://k', keyformat: 'identity' }), false);
  const live = parseM3U8('#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\na.ts\n', 'https://x/y.m3u8');
  assert.equal(live.live, true);
});

test('xml parser', () => {
  const d = parseXml('<?xml version="1.0"?><!-- c --><a x="1 &amp; 2"><b/><c>hi &lt;there&gt;<![CDATA[<raw>]]></c><ns:d ns:y="z"/></a>');
  const a = d.one('a');
  assert.equal(a.attr('x'), '1 & 2');
  assert.equal(a.one('c').textContent(), 'hi <there><raw>');
  assert.equal(a.one('d').attr('y'), 'z');
});

test('mpd: SegmentTemplate + timeline, multiple adaptation sets', () => {
  const mpd = `<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT0H0M12.000S">
  <BaseURL>https://cdn.ex.com/v/</BaseURL>
  <Period id="1">
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <SegmentTemplate timescale="1000" initialization="$RepresentationID$/init.mp4" media="$RepresentationID$/seg-$Number%05d$-$Time$.m4s" startNumber="1">
        <SegmentTimeline><S t="0" d="4000" r="2"/></SegmentTimeline>
      </SegmentTemplate>
      <Representation id="v1080" bandwidth="4000000" width="1920" height="1080" codecs="avc1.640028"/>
      <Representation id="v720" bandwidth="2000000" width="1280" height="720" codecs="avc1.4d401f"/>
    </AdaptationSet>
    <AdaptationSet contentType="audio" mimeType="audio/mp4" lang="en">
      <Role schemeIdUri="urn:mpeg:dash:role:2011" value="main"/>
      <Representation id="a1" bandwidth="128000" codecs="mp4a.40.2" audioSamplingRate="48000">
        <BaseURL>audio/a1.mp4</BaseURL>
        <SegmentBase indexRange="800-1200"><Initialization range="0-799"/></SegmentBase>
      </Representation>
    </AdaptationSet>
    <AdaptationSet contentType="text" mimeType="text/vtt" lang="de">
      <Representation id="t1" bandwidth="100"><BaseURL>subs/de.vtt</BaseURL></Representation>
    </AdaptationSet>
  </Period>
</MPD>`;
  const p = parseMPD(mpd, 'https://ex.com/manifest.mpd');
  assert.equal(p.duration, 12);
  assert.equal(p.video.length, 2);
  const v = p.video[0];
  assert.equal(v.segments.init.url, 'https://cdn.ex.com/v/v1080/init.mp4');
  assert.equal(v.segments.media.length, 3);
  assert.equal(v.segments.media[1].url, 'https://cdn.ex.com/v/v1080/seg-00002-4000.m4s');
  assert.equal(p.audio[0].segments.single, true);
  assert.equal(p.audio[0].segments.media[0].url, 'https://cdn.ex.com/v/audio/a1.mp4');
  assert.deepEqual(p.audio[0].roles, ['main']);
  assert.equal(p.text[0].lang, 'de');
  assert.equal(p.drm, false);
});

test('mpd: duration-based template + DRM', () => {
  const mpd = `<MPD type="static" mediaPresentationDuration="PT10S"><Period>
    <AdaptationSet mimeType="video/mp4"><ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"/>
      <SegmentTemplate timescale="90000" duration="360000" startNumber="0" media="v_$Number$.m4s" initialization="v_init.mp4"/>
      <Representation id="1" bandwidth="1" width="640" height="360"/>
    </AdaptationSet></Period></MPD>`;
  const p = parseMPD(mpd, 'https://ex.com/a/m.mpd');
  assert.equal(p.drm, true);
  assert.equal(p.video[0].segments.media.length, 3); // 10s / 4s = 2.5 -> 3
  assert.equal(p.video[0].segments.media[0].url, 'https://ex.com/a/v_0.m4s');
  assert.equal(fillTemplate('$$a$Number%03d$', { Number: 7 }), '$a007');
});

test('mpd: template without any duration is marked unbounded (not a single segment)', () => {
  const p = parseMPD('<MPD type="static"><Period><AdaptationSet mimeType="video/mp4"><SegmentTemplate timescale="1000" duration="2000" startNumber="1" media="s$Number$.m4s" initialization="i.mp4"/><Representation id="v" bandwidth="1"/></AdaptationSet></Period></MPD>', 'https://ex.com/a/m.mpd');
  const seg = p.video[0].segments;
  assert.equal(seg.media.length, 0);
  assert.equal(seg.unbounded.template, 's$Number$.m4s');
  assert.equal(seg.unbounded.startNumber, 1);
  assert.equal(seg.init.url, 'https://ex.com/a/i.mp4');
});

test('toml', () => {
  const t = parseToml(`# c
[default]
template = "%title - %hostname" # inline comment
max_length = 80
[[rule]]
url = 'youtube.com'
replace = [["\\\\s+", " "], ['a(b)', "$1"]]
force_doc_title = true
[[rule]]
url = "vimeo.com"
directory = """Vimeo
Videos"""
inline = { a = 1, b = "x" }
`);
  assert.equal(t.default.template, '%title - %hostname');
  assert.equal(t.default.max_length, 80);
  assert.equal(t.rule.length, 2);
  assert.deepEqual(t.rule[0].replace, [['\\s+', ' '], ['a(b)', '$1']]);
  assert.equal(t.rule[0].force_doc_title, true);
  assert.equal(t.rule[1].directory, 'Vimeo\nVideos');
  assert.deepEqual(t.rule[1].inline, { a: 1, b: 'x' });
  assert.throws(() => parseToml('a = \n'), /Line 1/);
  assert.throws(() => parseToml('a = 1\na = 2'), /Duplicate/);
});

test('smart naming', () => {
  const def = parseSmartNaming(DEFAULT_SMART_NAMING);
  assert.equal(def.ok, true);
  const r = buildName({ title: 'My: Video / Part 1?', pageUrl: 'https://www.example.com/x' }, def.config, 'Downloads/OpenGrab');
  assert.equal(r.name, 'My Video Part 1');
  assert.equal(r.directory, 'Downloads/OpenGrab');
  const cfg = parseSmartNaming(`[default]
template = "%title"
max_length = 10
[[rule]]
url = "youtube.com"
template = "%hostname - %selector"
directory = "YT"
replace = [["\\\\s+-\\\\s+", "_"]]
max_length = 100`).config;
  const y = buildName({ title: 'x', selectorText: 'Channel', pageUrl: 'https://m.youtube.com/watch' }, cfg, '');
  assert.equal(y.name, 'youtube.com_Channel');
  assert.equal(y.directory, 'YT');
  const long = buildName({ title: 'abcdefghijklmnop', pageUrl: 'https://a.com' }, cfg);
  assert.equal(long.name, 'abcdefghij');
  assert.equal(sanitizeSegment('CON'), '_CON');
  assert.equal(sanitizeSegment('  ...  '), 'video');
  assert.equal(cleanTitle('(3) Cool video - YouTube', 'www.youtube.com'), 'Cool video');
  const bad = parseSmartNaming('[[rule]]\nurl = "a.com"\nreplace = [["(", ""]]');
  assert.equal(bad.ok, false);
});

test('classify responses', () => {
  const H = (o) => headerMap(Object.entries(o).map(([name, value]) => ({ name, value })));
  assert.equal(classify({ url: 'https://a.com/v/master.m3u8?x=1', headers: H({ 'Content-Type': 'application/vnd.apple.mpegurl' }) }).kind, 'hls');
  assert.equal(classify({ url: 'https://a.com/playlist', headers: H({ 'Content-Type': 'application/x-mpegURL' }) }).kind, 'hls');
  assert.equal(classify({ url: 'https://a.com/m.mpd', headers: H({ 'Content-Type': 'application/dash+xml' }) }).kind, 'dash');
  const f = classify({ url: 'https://a.com/v.mp4', statusCode: 206, headers: H({ 'Content-Type': 'video/mp4', 'Content-Range': 'bytes 0-1/50000000' }) });
  assert.equal(f.kind, 'file'); assert.equal(f.size, 50000000); assert.equal(f.ext, 'mp4');
  assert.equal(classify({ url: 'https://a.com/seg1.ts', headers: H({ 'Content-Type': 'video/mp2t' }) }), null);
  assert.equal(classify({ url: 'https://a.com/click.mp3', headers: H({ 'Content-Type': 'audio/mpeg', 'Content-Length': '2000' }) }), null);
  assert.equal(classify({ url: 'https://a.com/click.mp3', allowSmall: true, headers: H({ 'Content-Type': 'audio/mpeg', 'Content-Length': '2000' }) }).media, 'audio');
  assert.equal(classify({ url: 'https://rr1.googlevideo.com/videoplayback?x', headers: H({ 'Content-Type': 'video/mp4' }) }), null);
  assert.equal(classify({ url: 'https://pubads.g.doubleclick.net/ad.mp4', headers: H({ 'Content-Type': 'video/mp4' }) }), null);
  const dl = classify({ url: 'https://a.com/get?id=1', headers: H({ 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="clip.webm"' }) });
  assert.equal(dl.ext, 'webm');
  assert.equal(classify({ url: 'https://a.com/x.mp4', statusCode: 404, headers: H({ 'Content-Type': 'video/mp4' }) }), null);
  const rh = filterReplayHeaders([{ name: 'Referer', value: 'https://a.com/' }, { name: 'Range', value: 'bytes=0-' }, { name: 'Sec-Fetch-Mode', value: 'cors' }, { name: 'X-Token', value: 't' }]);
  assert.deepEqual(rh, [['Referer', 'https://a.com/'], ['X-Token', 't']]);
});

test('variant selection', () => {
  const vs = [
    { id: 'a', kind: 'av', width: 1920, height: 1080, codecs: 'vp9', bitrate: 3e6 },
    { id: 'b', kind: 'av', width: 1920, height: 1080, codecs: 'avc1.640028', bitrate: 4e6 },
    { id: 'c', kind: 'av', width: 1280, height: 720, codecs: 'avc1', bitrate: 2e6 },
    { id: 'd', kind: 'av', width: 3840, height: 2160, codecs: 'vp9', bitrate: 9e6 },
    { id: 'e', kind: 'audio', bitrate: 128e3 },
  ];
  assert.equal(pickVariant(vs, '1080').id, 'b');
  assert.equal(pickVariant(vs, 'highest').id, 'd');
  assert.equal(pickVariant(vs, '720').id, 'c');
  assert.equal(pickVariant(vs, '480').id, 'c'); // nothing fits: smallest
  assert.equal(pickVariant(vs, '1080', { audioOnly: true }).id, 'e');
  assert.equal(pickVariant([{ id: 'p', kind: 'av', width: 1080, height: 1920 }, { id: 'q', kind: 'av', width: 720, height: 1280 }], '720').id, 'q');
  assert.equal(variantLabel({ container: 'mp4', width: 1280, height: 720 }), 'MP4 - 1280x720');
  assert.equal(variantLabel({ container: 'webm', width: 640, height: 360, fps: 60 }), 'WEBM - 640x360 60fps');
  const tracks = [{ lang: 'fr' }, { lang: 'en-US', isOriginal: true }, { lang: 'de', isDefault: true }];
  assert.equal(pickAudioTrack(tracks, { preferOriginal: true, langs: ['de'] }).lang, 'en-US');
  assert.equal(pickAudioTrack(tracks, { preferOriginal: false, langs: ['fr-CA'] }).lang, 'fr');
  assert.deepEqual(pickSubtitles([{ lang: 'en' }, { lang: 'es' }, { lang: 'en', autoGenerated: true }], ['es', 'en']).map((s) => s.lang), ['es', 'en']);
});

test('languages', () => {
  assert.equal(normalizeLang('ENG'), 'en');
  assert.equal(normalizeLang('en_US'), 'en-us');
  assert.equal(normalizeLang('pt-BR.4'), 'pt-br');
  assert.equal(toIso639_2('de-DE'), 'deu');
  assert.equal(toIso639_2('xx'), 'und');
  assert.equal(pickByLanguage([{ lang: 'eng' }, { lang: 'spa' }], ['es']).lang, 'spa');
  assert.equal(parseIsoDuration('PT1H2M3.5S'), 3723.5);
});

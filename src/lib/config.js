// Project-level constants.
//
// Set GITHUB_REPO to "<owner>/<repo>" before publishing. Until then, remote rule updates are
// disabled and "Report" / "Help translate" links point to a placeholder.
export const GITHUB_REPO = 'Huntsman3800/opengrab';

export const REPO_CONFIGURED = !GITHUB_REPO.startsWith('YOUR-');
export const REPO_URL = `https://github.com/${GITHUB_REPO}`;
export const ISSUES_URL = `${REPO_URL}/issues/new`;
export const RULES_URL = REPO_CONFIGURED
  ? `https://raw.githubusercontent.com/${GITHUB_REPO}/main/rules/rules.json`
  : null;
export const TRANSLATE_URL = `${REPO_URL}/blob/main/CONTRIBUTING.md#translations`;

export const APP_NAME = 'OpenGrab';
export const MAX_ITEMS_PER_TAB = 80;
export const RULES_REFRESH_HOURS = 12;

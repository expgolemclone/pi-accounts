export const DOWNLOAD = "Download all — add and update linked logins on this PC";
export const UPLOAD = "Upload all — add and update shared logins as plain JSON";
export const DELETE_ALL = "Delete all from GitHub — keep linked logins on this PC";

export const githubActions = [
  { value: "github download", label: DOWNLOAD },
  { value: "github upload", label: UPLOAD },
  { value: "github delete all", label: DELETE_ALL },
];

const completions = [
  { value: "github", label: "github", description: "Manage shared OpenAI logins in a private GitHub repository" },
  ...githubActions.map(({ value, label }) => ({ value, label: value, description: label })),
];

export function completeGitHubCommand(prefix: string) {
  const matches = completions.filter(({ value }) => value.startsWith(prefix));
  return matches.length ? matches : null;
}

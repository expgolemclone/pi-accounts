const actions = [
  ["pull", "", "Add and update linked logins on this PC"],
  ["push", "", "Add and update GitHub logins as plain JSON"],
  ["pull", "--mirror", "Replace logins on this PC, deleting those not on GitHub"],
  ["push", "--mirror", "Replace GitHub logins, deleting those not on this PC"],
  ["unshare", "", "Remove one login from GitHub and keep it here if linked"],
  ["unshare", "--all", "Remove all logins from GitHub and keep linked logins here"],
] as const;

export const githubActions = actions.map(([verb, flag, description]) => {
  const name = flag ? `${verb} ${flag}` : verb;
  return { verb, flag, name, value: `github ${name}`, label: `${name} — ${description}`, description };
});

const completions = [
  { value: "github", label: "github", description: "Manage OpenAI and Codex logins in a private GitHub repository" },
  ...githubActions.map(({ value, description }) => ({ value, label: value, description })),
];

export function completeGitHubCommand(prefix: string) {
  const matches = completions.filter(({ value }) => value.startsWith(prefix));
  return matches.length ? matches : null;
}

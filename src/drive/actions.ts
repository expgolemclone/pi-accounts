export const DOWNLOAD = "Download all — add and update linked logins on this PC";
export const UPLOAD = "Upload all — add and update shared logins as plain JSON";
export const DELETE_ALL = "Delete all from Drive — keep linked logins on this PC";

export const driveActions = [
  { value: "drive download", label: DOWNLOAD },
  { value: "drive upload", label: UPLOAD },
  { value: "drive delete all", label: DELETE_ALL },
];

const completions = [
  { value: "drive", label: "drive", description: "Manage shared OpenAI logins in Google Drive" },
  ...driveActions.map(({ value, label }) => ({ value, label: value, description: label })),
];

export function completeDriveCommand(prefix: string) {
  const matches = completions.filter(({ value }) => value.startsWith(prefix));
  return matches.length ? matches : null;
}

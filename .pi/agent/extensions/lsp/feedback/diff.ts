import { generateUnifiedPatch } from "@earendil-works/pi-coding-agent";

export const changeNote = (before: string, after: string, rel: string): string => {
  const diff = generateUnifiedPatch(rel, before, after).split("\n").slice(2).join("\n").trim();

  if (diff.length <= 6 * 1024) {
    return `[lsp-feedback] auto-fixed and formatted \`${rel}\` on disk. The file now differs from your last view only by this diff, so edit it without a re-read:\n\n\`\`\`diff\n${diff}\n\`\`\``;
  }

  return `[lsp-feedback] auto-fixed and formatted \`${rel}\` on disk. The diff is too large to show, so re-read the file before your next edit to it.`;
};

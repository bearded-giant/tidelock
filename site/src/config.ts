export const site = {
  title: "foreman",
  description:
    "foreman makes Codex models and agy's Gemini models available to Claude Code as subagents: Claude plans and reviews, and hands implementation to a delegate in its own git worktree. Claude answers their questions and reviews the diff before anything is committed.",
  metaDescription:
    "Claude Code runs Codex and agy (Gemini) as subagents in git worktrees with foreman. Hand over a contract, answer questions, and review before any commit.",
  url: "https://foreman.steamfield.io",
  author: "Riley Hilliard",
  image: "/og/index.webp",
  repo: "https://github.com/steamfield/foreman",
  readme: "https://github.com/steamfield/foreman#readme",
  npm: "https://www.npmjs.com/package/@steamfield/foreman",
  nav: [
    { label: "Docs", href: "/docs" },
    { label: "How it works", href: "/#lifecycle" },
    { label: "Commands", href: "/#commands" },
    { label: "Blog", href: "/blog" },
  ],
};

/** Docs sidebar sections, in display order. Guide pages are assigned to one in src/lib/guide.ts. */
export const docsGroups = [
  { id: "getting-started", label: "Getting started" },
  { id: "guides", label: "Guides" },
  { id: "reference", label: "Reference" },
] as const;

if (!["https:", "http:"].includes(new URL(site.url).protocol)) {
  throw new Error("Set site.url to an absolute HTTP or HTTPS production URL.");
}

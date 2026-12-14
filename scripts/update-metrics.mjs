import fs from "node:fs";
import path from "node:path";

const USERNAME = process.env.GH_USERNAME || "Aaryanvyas";
const TOKEN = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
const ROOT_DIR = process.cwd();

if (!TOKEN) {
  console.error("Missing GITHUB_TOKEN or GH_TOKEN environment variable.");
  process.exit(1);
}

const GRAPHQL_QUERY = `
query($login: String!, $searchQuery: String!) {
  user(login: $login) {
    followers {
      totalCount
    }
    repositories(
      first: 100
      ownerAffiliations: OWNER
      isFork: false
      privacy: PUBLIC
      orderBy: { field: STARGAZERS, direction: DESC }
    ) {
      totalCount
      nodes {
        name
        stargazerCount
        forkCount
        languages(first: 10, orderBy: { field: SIZE, direction: DESC }) {
          edges {
            size
            node {
              name
              color
            }
          }
        }
      }
    }
    contributionsCollection {
      totalCommitContributions
      totalPullRequestContributions
      totalIssueContributions
      totalPullRequestReviewContributions
      restrictedContributionsCount
      contributionCalendar {
        totalContributions
        weeks {
          contributionDays {
            date
            contributionCount
          }
        }
      }
    }
  }
  mergedPrs: search(query: $searchQuery, type: ISSUE, first: 6) {
    issueCount
    nodes {
      ... on PullRequest {
        number
        title
        url
        mergedAt
        repository {
          nameWithOwner
        }
      }
    }
  }
}
`;

function escXml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function fmtNum(n) {
  return Number(n).toLocaleString("en-US");
}

function fmtDateLabel(isoDate) {
  if (!isoDate) return "—";
  const d = new Date(`${isoDate}T00:00:00Z`);
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
}

function computeStreaks(days) {
  const sorted = [...days].sort((a, b) => a.date.localeCompare(b.date));
  if (sorted.length === 0) {
    return { current: 0, currentRange: "—", longest: 0, longestRange: "—" };
  }

  let longest = 0;
  let longestStart = "";
  let longestEnd = "";
  let run = 0;
  let runStart = "";

  for (const day of sorted) {
    if (day.contributionCount > 0) {
      if (run === 0) runStart = day.date;
      run += 1;
      if (run >= longest) {
        longest = run;
        longestStart = runStart;
        longestEnd = day.date;
      }
    } else {
      run = 0;
      runStart = "";
    }
  }

  // Allow today to still be 0 without breaking yesterday's active streak.
  let idx = sorted.length - 1;
  if (idx >= 0 && sorted[idx].contributionCount === 0 && idx > 0 && sorted[idx - 1].contributionCount > 0) {
    idx -= 1;
  }

  let current = 0;
  const currentEnd = idx >= 0 && sorted[idx].contributionCount > 0 ? sorted[idx].date : "";
  let currentStart = currentEnd;
  while (idx >= 0 && sorted[idx].contributionCount > 0) {
    current += 1;
    currentStart = sorted[idx].date;
    idx -= 1;
  }

  return {
    current,
    currentRange: current > 0 ? `${fmtDateLabel(currentStart)} – ${fmtDateLabel(currentEnd)}` : "No active streak",
    longest,
    longestRange: longest > 0 ? `${fmtDateLabel(longestStart)} – ${fmtDateLabel(longestEnd)}` : "—",
  };
}

function renderOverviewSvg(stats) {
  const rows = [
    { label: "Total Stars Earned", value: fmtNum(stats.totalStars), color: "#00f0ff" },
    { label: "Merged Pull Requests", value: fmtNum(stats.mergedPrCount), color: "#ff007f" },
    { label: "Contributions (Past Year)", value: fmtNum(stats.totalContributions), color: "#a855f7" },
    { label: "Commits / PRs / Reviews", value: `${fmtNum(stats.commits)} / ${fmtNum(stats.prs)} / ${fmtNum(stats.reviews)}`, color: "#34d399" },
    { label: "Public Source Repos", value: `${fmtNum(stats.publicRepos)} repos`, color: "#e2e8f0" },
  ];

  const rowsMarkup = rows
    .map((r, i) => {
      const y = 78 + i * 28;
      return `
  <text x="24" y="${y}" fill="#94a3b8" font-family="ui-sans-serif, system-ui, -apple-system, sans-serif" font-size="13">${escXml(r.label)}</text>
  <text x="391" y="${y}" text-anchor="end" fill="${r.color}" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="13" font-weight="700">${escXml(r.value)}</text>`;
    })
    .join("");

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 415 230" width="415" height="230">
  <defs>
    <linearGradient id="accent" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#00f0ff" />
      <stop offset="50%" stop-color="#a855f7" />
      <stop offset="100%" stop-color="#ff007f" />
    </linearGradient>
  </defs>
  <rect x="0.5" y="0.5" width="414" height="229" rx="12" fill="#06020f" stroke="#a855f7" stroke-opacity="0.65" />
  <rect x="0" y="0" width="415" height="3" rx="2" fill="url(#accent)" />
  <text x="24" y="34" fill="#00f0ff" font-family="ui-sans-serif, system-ui, -apple-system, sans-serif" font-size="16" font-weight="700">${escXml(USERNAME)}&apos;s GitHub Stats</text>
  <text x="391" y="34" text-anchor="end" fill="#64748b" font-family="ui-monospace, monospace" font-size="11">Updated ${escXml(stats.updatedDate)}</text>
  <line x1="24" y1="48" x2="391" y2="48" stroke="#a855f7" stroke-opacity="0.25" />
  ${rowsMarkup}
  <text x="24" y="214" fill="#64748b" font-family="ui-monospace, monospace" font-size="10">Synced daily via GitHub Actions • Followers: ${fmtNum(stats.followers)} • Forks: ${fmtNum(stats.totalForks)}</text>
</svg>
`;
}

function renderLanguagesSvg(languages, updatedDate) {
  const top = languages.slice(0, 6);
  const totalBytes = top.reduce((sum, l) => sum + l.size, 0) || 1;

  let barX = 24;
  const barWidth = 367;
  const segments = top
    .map((lang) => {
      const w = Math.max(4, (lang.size / totalBytes) * barWidth);
      const seg = `<rect x="${barX.toFixed(1)}" y="60" width="${w.toFixed(1)}" height="10" fill="${escXml(lang.color)}" />`;
      barX += w;
      return seg;
    })
    .join("");

  const legend = top
    .map((lang, i) => {
      const col = i % 2;
      const row = Math.floor(i / 2);
      const x = 24 + col * 190;
      const y = 104 + row * 34;
      const pct = ((lang.size / totalBytes) * 100).toFixed(1);
      return `
  <circle cx="${x + 5}" cy="${y - 4}" r="5" fill="${escXml(lang.color)}" />
  <text x="${x + 17}" y="${y}" fill="#e2e8f0" font-family="ui-sans-serif, system-ui, -apple-system, sans-serif" font-size="13">${escXml(lang.name)}</text>
  <text x="${x + 172}" y="${y}" text-anchor="end" fill="#94a3b8" font-family="ui-monospace, monospace" font-size="12">${pct}%</text>`;
    })
    .join("");

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 415 230" width="415" height="230">
  <defs>
    <linearGradient id="accentLang" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#ff007f" />
      <stop offset="50%" stop-color="#a855f7" />
      <stop offset="100%" stop-color="#00f0ff" />
    </linearGradient>
    <clipPath id="barClip">
      <rect x="24" y="60" width="367" height="10" rx="5" />
    </clipPath>
  </defs>
  <rect x="0.5" y="0.5" width="414" height="229" rx="12" fill="#06020f" stroke="#a855f7" stroke-opacity="0.65" />
  <rect x="0" y="0" width="415" height="3" rx="2" fill="url(#accentLang)" />
  <text x="24" y="34" fill="#00f0ff" font-family="ui-sans-serif, system-ui, -apple-system, sans-serif" font-size="16" font-weight="700">Top Languages</text>
  <text x="391" y="34" text-anchor="end" fill="#64748b" font-family="ui-monospace, monospace" font-size="11">Across source repos</text>
  <g clip-path="url(#barClip)">
    ${segments}
  </g>
  ${legend}
  <text x="24" y="214" fill="#64748b" font-family="ui-monospace, monospace" font-size="10">Computed from repository byte counts • Updated ${escXml(updatedDate)}</text>
</svg>
`;
}

function renderStreakSvg(stats) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 850 155" width="850" height="155">
  <defs>
    <linearGradient id="accentStreak" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#00f0ff" />
      <stop offset="50%" stop-color="#a855f7" />
      <stop offset="100%" stop-color="#ff007f" />
    </linearGradient>
  </defs>
  <rect x="0.5" y="0.5" width="849" height="154" rx="12" fill="#06020f" stroke="#a855f7" stroke-opacity="0.65" />
  <rect x="0" y="0" width="850" height="3" rx="2" fill="url(#accentStreak)" />

  <text x="142" y="54" text-anchor="middle" fill="#e2e8f0" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="28" font-weight="800">${fmtNum(stats.totalContributions)}</text>
  <text x="142" y="84" text-anchor="middle" fill="#a855f7" font-family="ui-sans-serif, system-ui, sans-serif" font-size="14" font-weight="600">Total Contributions</text>
  <text x="142" y="108" text-anchor="middle" fill="#94a3b8" font-family="ui-monospace, monospace" font-size="11">Rolling 12-Month Calendar</text>

  <line x1="283" y1="24" x2="283" y2="130" stroke="#a855f7" stroke-opacity="0.28" />

  <circle cx="425" cy="48" r="24" fill="none" stroke="#ff007f" stroke-width="2.5" stroke-opacity="0.7" />
  <text x="425" y="56" text-anchor="middle" fill="#00f0ff" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="24" font-weight="800">${fmtNum(stats.streak.current)}</text>
  <text x="425" y="92" text-anchor="middle" fill="#ff007f" font-family="ui-sans-serif, system-ui, sans-serif" font-size="14" font-weight="700">Current Streak (Days)</text>
  <text x="425" y="114" text-anchor="middle" fill="#94a3b8" font-family="ui-monospace, monospace" font-size="11">${escXml(stats.streak.currentRange)}</text>

  <line x1="566" y1="24" x2="566" y2="130" stroke="#a855f7" stroke-opacity="0.28" />

  <text x="708" y="54" text-anchor="middle" fill="#e2e8f0" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="28" font-weight="800">${fmtNum(stats.streak.longest)}</text>
  <text x="708" y="84" text-anchor="middle" fill="#a855f7" font-family="ui-sans-serif, system-ui, sans-serif" font-size="14" font-weight="600">Longest Streak (Days)</text>
  <text x="708" y="108" text-anchor="middle" fill="#94a3b8" font-family="ui-monospace, monospace" font-size="11">${escXml(stats.streak.longestRange)}</text>

  <text x="425" y="140" text-anchor="middle" fill="#64748b" font-family="ui-monospace, monospace" font-size="10">Automated daily refresh at 00:30 UTC • Updated ${escXml(stats.updatedDate)}</text>
</svg>
`;
}

function replaceBlock(content, markerName, replacement) {
  const startTag = `<!-- ${markerName}:START -->`;
  const endTag = `<!-- ${markerName}:END -->`;
  const startIdx = content.indexOf(startTag);
  const endIdx = content.indexOf(endTag);
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    return content;
  }
  return `${content.slice(0, startIdx)}${startTag}${replacement}${content.slice(endIdx)}`;
}

async function fetchMetrics() {
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      "Content-Type": "application/json",
      "User-Agent": "aaryanvyas-profile-metrics-bot",
    },
    body: JSON.stringify({
      query: GRAPHQL_QUERY,
      variables: {
        login: USERNAME,
        searchQuery: `author:${USERNAME} type:pr is:merged`,
      },
    }),
  });

  if (!res.ok) {
    throw new Error(`GitHub GraphQL error ${res.status}: ${await res.text()}`);
  }

  const json = await res.json();
  if (json.errors?.length) {
    throw new Error(`GraphQL errors: ${JSON.stringify(json.errors)}`);
  }

  const user = json.data.user;
  const repos = user.repositories.nodes ?? [];
  const totalStars = repos.reduce((sum, r) => sum + (r.stargazerCount ?? 0), 0);
  const totalForks = repos.reduce((sum, r) => sum + (r.forkCount ?? 0), 0);

  const langTotals = new Map();
  for (const repo of repos) {
    for (const edge of repo.languages?.edges ?? []) {
      const name = edge.node?.name;
      if (!name) continue;
      const existing = langTotals.get(name) ?? { name, size: 0, color: edge.node?.color || "#94a3b8" };
      existing.size += edge.size ?? 0;
      langTotals.set(name, existing);
    }
  }

  const languages = [...langTotals.values()].sort((a, b) => b.size - a.size);
  const cc = user.contributionsCollection;
  const days = (cc.contributionCalendar?.weeks ?? []).flatMap((w) => w.contributionDays ?? []);
  const streak = computeStreaks(days);
  const updatedDate = new Date().toISOString().slice(0, 10);

  return {
    followers: user.followers?.totalCount ?? 0,
    publicRepos: user.repositories?.totalCount ?? repos.length,
    totalStars,
    totalForks,
    mergedPrCount: json.data.mergedPrs?.issueCount ?? 0,
    recentMergedPrs: (json.data.mergedPrs?.nodes ?? []).filter((p) => p && p.url),
    totalContributions: cc.contributionCalendar?.totalContributions ?? 0,
    commits: (cc.totalCommitContributions ?? 0) + (cc.restrictedContributionsCount ?? 0),
    prs: cc.totalPullRequestContributions ?? 0,
    reviews: cc.totalPullRequestReviewContributions ?? 0,
    languages,
    streak,
    updatedDate,
  };
}

async function run() {
  const stats = await fetchMetrics();

  fs.writeFileSync(path.join(ROOT_DIR, "metrics-overview.svg"), renderOverviewSvg(stats), "utf8");
  fs.writeFileSync(path.join(ROOT_DIR, "metrics-languages.svg"), renderLanguagesSvg(stats.languages, stats.updatedDate), "utf8");
  fs.writeFileSync(path.join(ROOT_DIR, "metrics-streak.svg"), renderStreakSvg(stats), "utf8");

  const readmePath = path.join(ROOT_DIR, "README.md");
  let readme = fs.readFileSync(readmePath, "utf8");

  readme = replaceBlock(readme, "MERGED_PRS_COUNT", `${fmtNum(stats.mergedPrCount)}+ merged pull requests`);

  const recentPrLines =
    stats.recentMergedPrs.length > 0
      ? stats.recentMergedPrs
          .slice(0, 5)
          .map(
            (pr) =>
              `- [\`${pr.repository.nameWithOwner}#${pr.number}\`](${pr.url}) — ${pr.title.replace(/\|/g, "\\|")}`,
          )
          .join("\n")
      : "- No recent merged pull requests found.";

  const topLangLine = stats.languages
    .slice(0, 4)
    .map((l) => l.name)
    .join(", ");

  const summaryBlock = [
    "",
    `- **Latest Snapshot (${stats.updatedDate}):** **${fmtNum(stats.mergedPrCount)}** merged PRs • **${fmtNum(stats.totalContributions)}** contributions (12m) • **${stats.streak.current}d** active streak (**${stats.streak.longest}d** best) • **${fmtNum(stats.publicRepos)}** public repos • Top stack: ${topLangLine}`,
    "",
    "**Recently Merged Open-Source PRs:**",
    recentPrLines,
    "",
  ].join("\n");

  readme = replaceBlock(readme, "RECENT_PRS", summaryBlock);
  fs.writeFileSync(readmePath, readme, "utf8");

  console.log(
    `Updated metrics for ${USERNAME}: mergedPrs=${stats.mergedPrCount}, contributions=${stats.totalContributions}, streak=${stats.streak.current}d/${stats.streak.longest}d, stars=${stats.totalStars}`,
  );
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});

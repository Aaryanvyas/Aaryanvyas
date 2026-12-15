import fs from "node:fs";
import path from "node:path";

const USERNAME = process.env.GH_USERNAME || "Aaryanvyas";
const TOKEN = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
const ROOT_DIR = process.cwd();

if (!TOKEN) {
  console.error("Missing GITHUB_TOKEN or GH_TOKEN environment variable.");
  process.exit(1);
}

const BASE_GRAPHQL_QUERY = `
query($login: String!, $searchQuery: String!) {
  user(login: $login) {
    name
    bio
    avatarUrl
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
        description
        url
        homepageUrl
        stargazerCount
        forkCount
        primaryLanguage {
          name
          color
        }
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
      contributionYears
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
  mergedPrs: search(query: $searchQuery, type: ISSUE, first: 8) {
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
  return d.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
}

async function runGraphQL(query, variables) {
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      "Content-Type": "application/json",
      "User-Agent": "aaryanvyas-profile-metrics-bot",
    },
    body: JSON.stringify({ query, variables }),
  });

  if (!res.ok) {
    throw new Error(`GitHub GraphQL error ${res.status}: ${await res.text()}`);
  }

  const json = await res.json();
  if (json.errors?.length) {
    throw new Error(`GraphQL errors: ${JSON.stringify(json.errors)}`);
  }
  return json.data;
}

function computeStreaks(days) {
  const dedup = new Map();
  for (const d of days) {
    const prev = dedup.get(d.date) ?? 0;
    if (d.contributionCount >= prev) {
      dedup.set(d.date, d.contributionCount);
    }
  }
  const todayIso = new Date().toISOString().slice(0, 10);
  const sorted = [...dedup.entries()]
    .filter(([date]) => date <= todayIso)
    .map(([date, contributionCount]) => ({ date, contributionCount }))
    .sort((a, b) => a.date.localeCompare(b.date));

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
  if (
    idx >= 0 &&
    sorted[idx].contributionCount === 0 &&
    idx > 0 &&
    sorted[idx - 1].contributionCount > 0
  ) {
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
    currentRange:
      current > 0 ? `${fmtDateLabel(currentStart)} – ${fmtDateLabel(currentEnd)}` : "No active streak",
    longest,
    longestRange:
      longest > 0 ? `${fmtDateLabel(longestStart)} – ${fmtDateLabel(longestEnd)}` : "—",
  };
}

function heatLevel(count, maxCount) {
  if (count <= 0) return 0;
  if (maxCount <= 4) return Math.min(4, count);
  if (count <= 2) return 1;
  if (count <= 5) return 2;
  if (count <= 10) return 3;
  return 4;
}

const ISO_PALETTE = {
  0: { top: "#161b22", left: "#11161d", right: "#0b0f14", stroke: "#262c36" },
  1: { top: "#0e4429", left: "#0a331f", right: "#062315", stroke: "#196127" },
  2: { top: "#006d32", left: "#005427", right: "#003d1c", stroke: "#238636" },
  3: { top: "#26a641", left: "#1b7e31", right: "#145d24", stroke: "#3fb950" },
  4: { top: "#39d353", left: "#26a641", right: "#196c2e", stroke: "#6ee7b7" },
};

const GOLD_PEAK = { top: "#fbbf24", left: "#d97706", right: "#92400e", stroke: "#fde68a" };

function renderCommitsSvg(stats) {
  const width = 850;
  const years = stats.yearlyCalendars;
  const rollingWeeks = (stats.rollingWeeks ?? []).slice(-53);
  const maxYearTotal = Math.max(...years.map((y) => y.totalContributions), 1);
  const rollingMax = Math.max(
    ...rollingWeeks.flatMap((w) => (w.contributionDays ?? []).map((d) => d.contributionCount)),
    1,
  );

  // Isometric 3D grid geometry centered cleanly
  const dx = 6.75;
  const dy = 3.55;
  const cols = rollingWeeks.length || 53;
  const rows = 7;
  const originX = 425 - ((cols - 1 - (rows - 1)) * dx) / 2;
  const originY = 188 - ((cols - 1 + (rows - 1)) * dy) / 2;

  const prisms = [];
  for (let col = 0; col < rollingWeeks.length; col += 1) {
    const days = rollingWeeks[col].contributionDays ?? [];
    for (const day of days) {
      const row = new Date(`${day.date}T00:00:00Z`).getUTCDay();
      const count = day.contributionCount;
      const level = heatLevel(count, rollingMax);
      const isPeakHighlight = count >= Math.max(20, Math.round(rollingMax * 0.55));
      const colors = isPeakHighlight ? GOLD_PEAK : ISO_PALETTE[level];
      const cx = originX + (col - row) * dx;
      const cy = originY + (col + row) * dy;
      const h =
        count <= 0
          ? 3
          : Math.min(48, Math.max(7, Math.round(7 + Math.sqrt(count / rollingMax) * 41)));

      const topY = cy - h;
      const pTop = `${cx.toFixed(1)},${(topY - dy).toFixed(1)} ${(cx + dx).toFixed(1)},${topY.toFixed(1)} ${cx.toFixed(1)},${(topY + dy).toFixed(1)} ${(cx - dx).toFixed(1)},${topY.toFixed(1)}`;
      const pLeft = `${(cx - dx).toFixed(1)},${topY.toFixed(1)} ${cx.toFixed(1)},${(topY + dy).toFixed(1)} ${cx.toFixed(1)},${(cy + dy).toFixed(1)} ${(cx - dx).toFixed(1)},${cy.toFixed(1)}`;
      const pRight = `${cx.toFixed(1)},${(topY + dy).toFixed(1)} ${(cx + dx).toFixed(1)},${topY.toFixed(1)} ${(cx + dx).toFixed(1)},${cy.toFixed(1)} ${cx.toFixed(1)},${(cy + dy).toFixed(1)}`;

      const cls = level > 0 ? ` class="t${col % 8}"` : "";
      prisms.push(
        `<g${cls}><title>${escXml(day.date)}: ${count} contribution(s)</title>` +
          `<polygon points="${pLeft}" fill="${colors.left}" />` +
          `<polygon points="${pRight}" fill="${colors.right}" />` +
          `<polygon points="${pTop}" fill="${colors.top}" stroke="${colors.stroke}" stroke-width="0.4" />` +
          `</g>`,
      );
    }
  }

  // Yearwise Bento Cards row below 3D Skyline
  const displayedYears = years.slice(0, 4);
  const cardsY = 330;
  const cardH = 84;
  const padX = 24;
  const cardGap = 12;
  const totalInnerW = width - padX * 2;
  const cardW = (totalInnerW - cardGap * Math.max(0, displayedYears.length - 1)) / Math.max(1, displayedYears.length);

  const yearCards = displayedYears
    .map((yr, idx) => {
      const x = padX + idx * (cardW + cardGap);
      const isPrimary = idx === 0;
      const fillRatio = Math.max(0.06, yr.totalContributions / maxYearTotal);
      const trackW = cardW - 28;
      const barW = Math.round(trackW * fillRatio);
      return `
  <g>
    <rect x="${x.toFixed(1)}" y="${cardsY}" width="${cardW.toFixed(1)}" height="${cardH}" rx="10" fill="#161b22" stroke="${isPrimary ? "#238636" : "#30363d"}" />
    <rect x="${(x + 14).toFixed(1)}" y="${cardsY + 12}" width="46" height="20" rx="6" fill="${isPrimary ? "#238636" : "#21262d"}" />
    <text x="${(x + 37).toFixed(1)}" y="${cardsY + 26}" text-anchor="middle" fill="${isPrimary ? "#ffffff" : "#cbd5e1"}" font-family="ui-monospace, monospace" font-size="11" font-weight="700">${yr.year}</text>
    <text x="${(x + cardW - 14).toFixed(1)}" y="${cardsY + 26}" text-anchor="end" fill="${isPrimary ? "#39d353" : "#e2e8f0"}" font-family="ui-monospace, monospace" font-size="14" font-weight="800">${fmtNum(yr.totalContributions)}</text>
    <text x="${(x + 14).toFixed(1)}" y="${cardsY + 49}" fill="#8b949e" font-family="ui-monospace, monospace" font-size="10.5">${fmtNum(yr.commits)} commits · ${fmtNum(yr.prs)} PRs · ${yr.activeDays}d active</text>
    <rect x="${(x + 14).toFixed(1)}" y="${cardsY + 62}" width="${trackW.toFixed(1)}" height="6" rx="3" fill="#0d1117" />
    <rect x="${(x + 14).toFixed(1)}" y="${cardsY + 62}" width="${barW}" height="6" rx="3" fill="${isPrimary ? "#39d353" : "#38bdf8"}" />
  </g>`;
    })
    .join("");

  const height = 452;
  const waveRules = Array.from({ length: 8 }, (_, idx) => {
    const delay = (idx * 0.35).toFixed(2);
    return `.t${idx} { animation: towerGlow 3.6s ease-in-out ${delay}s infinite; }`;
  }).join("\n    ");

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">
  <defs>
    <linearGradient id="emeraldGrad" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#10b981" />
      <stop offset="60%" stop-color="#38bdf8" />
      <stop offset="100%" stop-color="#f59e0b" />
    </linearGradient>
    <pattern id="dotGrid" width="24" height="24" patternUnits="userSpaceOnUse">
      <circle cx="2" cy="2" r="0.9" fill="#8b949e" fill-opacity="0.14" />
    </pattern>
    <radialGradient id="topGlow" cx="50%" cy="15%" r="60%">
      <stop offset="0%" stop-color="#10b981" stop-opacity="0.12" />
      <stop offset="100%" stop-color="#0d1117" stop-opacity="0" />
    </radialGradient>
    <clipPath id="cardClip">
      <rect x="0" y="0" width="${width}" height="${height}" rx="12" />
    </clipPath>
  </defs>
  <style>
    @keyframes towerGlow {
      0%, 100% { opacity: 0.88; }
      50% { opacity: 1; }
    }
    @keyframes sweep {
      0% { transform: translateX(-220px); }
      100% { transform: translateX(960px); }
    }
    .sheen { animation: sweep 5.5s linear infinite; }
    ${waveRules}
  </style>

  <g clip-path="url(#cardClip)">
    <rect width="${width}" height="${height}" fill="#0d1117" />
    <rect width="${width}" height="${height}" fill="url(#dotGrid)" />
    <rect width="${width}" height="${height}" fill="url(#topGlow)" />
    <rect x="0" y="0" width="${width}" height="2.5" fill="url(#emeraldGrad)" />
    <rect x="0" y="0" width="160" height="2.5" fill="#ffffff" fill-opacity="0.35" class="sheen" />
  </g>
  <rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="12" fill="none" stroke="#30363d" />

  <text x="26" y="34" fill="#f0f6fc" font-family="ui-sans-serif, system-ui, -apple-system, sans-serif" font-size="18" font-weight="700">3D Isometric Commit Skyline</text>
  <rect x="308" y="18" width="54" height="20" rx="10" fill="#12261e" stroke="#238636" />
  <circle cx="320" cy="28" r="3.5" fill="#39d353">
    <animate attributeName="opacity" values="1;0.25;1" dur="1.8s" repeatCount="indefinite" />
  </circle>
  <text x="329" y="32" fill="#39d353" font-family="ui-monospace, monospace" font-size="10" font-weight="700">LIVE</text>
  <text x="26" y="55" fill="#8b949e" font-family="ui-monospace, monospace" font-size="11.5">All-time ${fmtNum(stats.allTimeContributions)} contributions (${years[years.length - 1]?.year ?? ""}–${years[0]?.year ?? ""}) · Peak ${fmtNum(stats.allTimePeakCount)}/day (${escXml(fmtDateLabel(stats.allTimePeakDate))})</text>

  <rect x="${width - 234}" y="19" width="210" height="28" rx="8" fill="#161b22" stroke="#30363d" />
  <text x="${width - 129}" y="37" text-anchor="middle" fill="#e6edf3" font-family="ui-monospace, monospace" font-size="11" font-weight="600">${fmtNum(stats.mergedPrCount)} Merged PRs · ${stats.streak.current}d Streak</text>

  ${prisms.join("")}
  ${yearCards}

  <text x="26" y="${height - 14}" fill="#8b949e" font-family="ui-monospace, monospace" font-size="10">Isometric 53-week skyline (gold peaks = high-output days) · Updated ${escXml(stats.updatedDate)}</text>
  <text x="${width - 24}" y="${height - 14}" text-anchor="end" fill="#38bdf8" font-family="ui-monospace, monospace" font-size="10">Interactive Explorer ↗ aaryanvyas.github.io</text>
</svg>
`;
}

function renderOverviewSvg(stats) {
  const rows = [
    { label: "Total Stars Earned", value: fmtNum(stats.totalStars), color: "#fbbf24" },
    { label: "Merged Pull Requests", value: fmtNum(stats.mergedPrCount), color: "#38bdf8" },
    { label: "All-Time Contributions", value: fmtNum(stats.allTimeContributions), color: "#39d353" },
    { label: "12m Commits / PRs / Reviews", value: `${fmtNum(stats.commits)} / ${fmtNum(stats.prs)} / ${fmtNum(stats.reviews)}`, color: "#cbd5e1" },
    { label: "Public Source Repos", value: `${fmtNum(stats.publicRepos)} repos`, color: "#e6edf3" },
  ];

  const rowsMarkup = rows
    .map((r, i) => {
      const y = 78 + i * 28;
      return `
  <text x="24" y="${y}" fill="#8b949e" font-family="ui-sans-serif, system-ui, -apple-system, sans-serif" font-size="13">${escXml(r.label)}</text>
  <text x="391" y="${y}" text-anchor="end" fill="${r.color}" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="13" font-weight="700">${escXml(r.value)}</text>`;
    })
    .join("");

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 415 230" width="415" height="230">
  <defs>
    <linearGradient id="accent" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#10b981" />
      <stop offset="60%" stop-color="#38bdf8" />
      <stop offset="100%" stop-color="#f59e0b" />
    </linearGradient>
    <clipPath id="clipOv"><rect width="415" height="230" rx="12" /></clipPath>
  </defs>
  <g clip-path="url(#clipOv)">
    <rect width="415" height="230" fill="#0d1117" />
    <rect x="0" y="0" width="415" height="2.5" fill="url(#accent)" />
  </g>
  <rect x="0.5" y="0.5" width="414" height="229" rx="12" fill="none" stroke="#30363d" />
  <text x="24" y="34" fill="#f0f6fc" font-family="ui-sans-serif, system-ui, -apple-system, sans-serif" font-size="16" font-weight="700">${escXml(USERNAME)}&apos;s GitHub Stats</text>
  <text x="391" y="34" text-anchor="end" fill="#8b949e" font-family="ui-monospace, monospace" font-size="11">Updated ${escXml(stats.updatedDate)}</text>
  <line x1="24" y1="48" x2="391" y2="48" stroke="#21262d" />
  ${rowsMarkup}
  <text x="24" y="214" fill="#8b949e" font-family="ui-monospace, monospace" font-size="10">Synced daily via GitHub Actions • Followers: ${fmtNum(stats.followers)} • Forks: ${fmtNum(stats.totalForks)}</text>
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
  <text x="${x + 17}" y="${y}" fill="#e6edf3" font-family="ui-sans-serif, system-ui, -apple-system, sans-serif" font-size="13">${escXml(lang.name)}</text>
  <text x="${x + 172}" y="${y}" text-anchor="end" fill="#8b949e" font-family="ui-monospace, monospace" font-size="12">${pct}%</text>`;
    })
    .join("");

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 415 230" width="415" height="230">
  <defs>
    <linearGradient id="accentLang" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#38bdf8" />
      <stop offset="55%" stop-color="#10b981" />
      <stop offset="100%" stop-color="#f59e0b" />
    </linearGradient>
    <clipPath id="barClip">
      <rect x="24" y="60" width="367" height="10" rx="5" />
    </clipPath>
    <clipPath id="cardLangClip">
      <rect width="415" height="230" rx="12" />
    </clipPath>
  </defs>
  <g clip-path="url(#cardLangClip)">
    <rect width="415" height="230" fill="#0d1117" />
    <rect x="0" y="0" width="415" height="2.5" fill="url(#accentLang)" />
  </g>
  <rect x="0.5" y="0.5" width="414" height="229" rx="12" fill="none" stroke="#30363d" />
  <text x="24" y="34" fill="#f0f6fc" font-family="ui-sans-serif, system-ui, -apple-system, sans-serif" font-size="16" font-weight="700">Top Languages</text>
  <text x="391" y="34" text-anchor="end" fill="#8b949e" font-family="ui-monospace, monospace" font-size="11">Across source repos</text>
  <g clip-path="url(#barClip)">
    ${segments}
  </g>
  ${legend}
  <text x="24" y="214" fill="#8b949e" font-family="ui-monospace, monospace" font-size="10">Computed from repository byte counts • Updated ${escXml(updatedDate)}</text>
</svg>
`;
}

function renderStreakSvg(stats) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 850 155" width="850" height="155">
  <defs>
    <linearGradient id="accentStreak" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#10b981" />
      <stop offset="50%" stop-color="#f59e0b" />
      <stop offset="100%" stop-color="#38bdf8" />
    </linearGradient>
  </defs>
  <rect x="0.5" y="0.5" width="849" height="154" rx="12" fill="#0d1117" stroke="#30363d" />
  <rect x="0" y="0" width="850" height="2.5" rx="2" fill="url(#accentStreak)" />

  <text x="142" y="54" text-anchor="middle" fill="#f0f6fc" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="28" font-weight="800">${fmtNum(stats.allTimeContributions)}</text>
  <text x="142" y="84" text-anchor="middle" fill="#38bdf8" font-family="ui-sans-serif, system-ui, sans-serif" font-size="14" font-weight="600">All-Time Contributions</text>
  <text x="142" y="108" text-anchor="middle" fill="#8b949e" font-family="ui-monospace, monospace" font-size="11">${stats.yearlyCalendars[stats.yearlyCalendars.length - 1]?.year ?? ""} – ${stats.yearlyCalendars[0]?.year ?? ""}</text>

  <line x1="283" y1="24" x2="283" y2="130" stroke="#21262d" />

  <circle cx="425" cy="48" r="24" fill="none" stroke="#f59e0b" stroke-width="2.5" stroke-opacity="0.8">
    <animate attributeName="r" values="23;26;23" dur="2.8s" repeatCount="indefinite" />
    <animate attributeName="stroke-opacity" values="0.9;0.4;0.9" dur="2.8s" repeatCount="indefinite" />
  </circle>
  <text x="425" y="56" text-anchor="middle" fill="#fbbf24" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="24" font-weight="800">${fmtNum(stats.streak.current)}</text>
  <text x="425" y="92" text-anchor="middle" fill="#f59e0b" font-family="ui-sans-serif, system-ui, sans-serif" font-size="14" font-weight="700">Current Streak (Days)</text>
  <text x="425" y="114" text-anchor="middle" fill="#8b949e" font-family="ui-monospace, monospace" font-size="11">${escXml(stats.streak.currentRange)}</text>

  <line x1="566" y1="24" x2="566" y2="130" stroke="#21262d" />

  <text x="708" y="54" text-anchor="middle" fill="#f0f6fc" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="28" font-weight="800">${fmtNum(stats.streak.longest)}</text>
  <text x="708" y="84" text-anchor="middle" fill="#39d353" font-family="ui-sans-serif, system-ui, sans-serif" font-size="14" font-weight="600">Longest Streak (Days)</text>
  <text x="708" y="108" text-anchor="middle" fill="#8b949e" font-family="ui-monospace, monospace" font-size="11">${escXml(stats.streak.longestRange)}</text>

  <text x="425" y="140" text-anchor="middle" fill="#8b949e" font-family="ui-monospace, monospace" font-size="10">Automated daily refresh at 00:30 UTC • Updated ${escXml(stats.updatedDate)}</text>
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
  const baseData = await runGraphQL(BASE_GRAPHQL_QUERY, {
    login: USERNAME,
    searchQuery: `author:${USERNAME} type:pr is:merged`,
  });

  const user = baseData.user;
  const years = [...(user.contributionsCollection?.contributionYears ?? [])].sort((a, b) => b - a);
  if (years.length === 0) {
    years.push(new Date().getUTCFullYear());
  }

  const yearAliases = years
    .map(
      (yr) => `
    y${yr}: contributionsCollection(from: "${yr}-01-01T00:00:00Z", to: "${yr}-12-31T23:59:59Z") {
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
    }`,
    )
    .join("\n");

  const yearsQuery = `query($login: String!) { user(login: $login) { ${yearAliases} } }`;
  const yearsData = await runGraphQL(yearsQuery, { login: USERNAME });

  const todayIso = new Date().toISOString().slice(0, 10);
  const yearlyCalendars = years.map((yr) => {
    const col = yearsData.user[`y${yr}`];
    const weeks = col?.contributionCalendar?.weeks ?? [];
    const days = weeks.flatMap((w) => w.contributionDays ?? []).filter((d) => d.date <= todayIso);
    let activeDays = 0;
    let maxDayCount = 0;
    let maxDayDate = "";
    for (const d of days) {
      if (d.contributionCount > 0) activeDays += 1;
      if (d.contributionCount >= maxDayCount) {
        maxDayCount = d.contributionCount;
        maxDayDate = d.date;
      }
    }
    return {
      year: yr,
      totalContributions: col?.contributionCalendar?.totalContributions ?? 0,
      commits: (col?.totalCommitContributions ?? 0) + (col?.restrictedContributionsCount ?? 0),
      prs: col?.totalPullRequestContributions ?? 0,
      issues: col?.totalIssueContributions ?? 0,
      reviews: col?.totalPullRequestReviewContributions ?? 0,
      activeDays,
      maxDayCount,
      maxDayDate,
      weeks,
    };
  });

  const allDays = yearlyCalendars.flatMap((y) =>
    y.weeks.flatMap((w) => w.contributionDays ?? []),
  );
  const allTimeContributions = yearlyCalendars.reduce((sum, y) => sum + y.totalContributions, 0);
  let allTimePeakCount = 0;
  let allTimePeakDate = "";
  for (const y of yearlyCalendars) {
    if (y.maxDayCount > allTimePeakCount) {
      allTimePeakCount = y.maxDayCount;
      allTimePeakDate = y.maxDayDate;
    }
  }

  const repos = user.repositories.nodes ?? [];
  const totalStars = repos.reduce((sum, r) => sum + (r.stargazerCount ?? 0), 0);
  const totalForks = repos.reduce((sum, r) => sum + (r.forkCount ?? 0), 0);

  const langTotals = new Map();
  for (const repo of repos) {
    for (const edge of repo.languages?.edges ?? []) {
      const name = edge.node?.name;
      if (!name) continue;
      const existing = langTotals.get(name) ?? {
        name,
        size: 0,
        color: edge.node?.color || "#94a3b8",
      };
      existing.size += edge.size ?? 0;
      langTotals.set(name, existing);
    }
  }

  const languages = [...langTotals.values()].sort((a, b) => b.size - a.size);
  const cc = user.contributionsCollection;
  const streak = computeStreaks(allDays);
  const updatedDate = todayIso;

  return {
    username: USERNAME,
    name: user.name || USERNAME,
    bio: user.bio || "",
    avatarUrl: user.avatarUrl || "",
    followers: user.followers?.totalCount ?? 0,
    publicRepos: user.repositories?.totalCount ?? repos.length,
    totalStars,
    totalForks,
    mergedPrCount: baseData.mergedPrs?.issueCount ?? 0,
    recentMergedPrs: (baseData.mergedPrs?.nodes ?? []).filter((p) => p && p.url),
    topRepos: repos.slice(0, 6).map((r) => ({
      name: r.name,
      description: r.description || "",
      url: r.url,
      homepageUrl: r.homepageUrl || "",
      stars: r.stargazerCount ?? 0,
      forks: r.forkCount ?? 0,
      language: r.primaryLanguage?.name || "",
      languageColor: r.primaryLanguage?.color || "#a855f7",
    })),
    totalContributions: cc.contributionCalendar?.totalContributions ?? 0,
    allTimeContributions,
    allTimePeakCount,
    allTimePeakDate,
    commits: (cc.totalCommitContributions ?? 0) + (cc.restrictedContributionsCount ?? 0),
    prs: cc.totalPullRequestContributions ?? 0,
    reviews: cc.totalPullRequestReviewContributions ?? 0,
    languages,
    streak,
    rollingWeeks: cc.contributionCalendar?.weeks ?? [],
    yearlyCalendars,
    updatedDate,
  };
}

async function run() {
  const stats = await fetchMetrics();

  fs.writeFileSync(path.join(ROOT_DIR, "metrics-overview.svg"), renderOverviewSvg(stats), "utf8");
  fs.writeFileSync(
    path.join(ROOT_DIR, "metrics-languages.svg"),
    renderLanguagesSvg(stats.languages, stats.updatedDate),
    "utf8",
  );
  fs.writeFileSync(path.join(ROOT_DIR, "metrics-streak.svg"), renderStreakSvg(stats), "utf8");
  fs.writeFileSync(path.join(ROOT_DIR, "metrics-commits.svg"), renderCommitsSvg(stats), "utf8");

  const dataDir = path.join(ROOT_DIR, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, "metrics.json"), `${JSON.stringify(stats, null, 2)}\n`, "utf8");

  const readmePath = path.join(ROOT_DIR, "README.md");
  let readme = fs.readFileSync(readmePath, "utf8");

  readme = replaceBlock(
    readme,
    "MERGED_PRS_COUNT",
    `${fmtNum(stats.mergedPrCount)}+ merged pull requests`,
  );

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
    `- **Latest Snapshot (${stats.updatedDate}):** **${fmtNum(stats.mergedPrCount)}** merged PRs • **${fmtNum(stats.allTimeContributions)}** total contributions (${stats.yearlyCalendars[stats.yearlyCalendars.length - 1]?.year}–${stats.yearlyCalendars[0]?.year}) • **${stats.streak.current}d** active streak (**${stats.streak.longest}d** best) • **${fmtNum(stats.publicRepos)}** public repos • Top stack: ${topLangLine}`,
    "",
    "**Recently Merged Open-Source PRs:**",
    recentPrLines,
    "",
  ].join("\n");

  readme = replaceBlock(readme, "RECENT_PRS", summaryBlock);
  fs.writeFileSync(readmePath, readme, "utf8");

  console.log(
    `Updated metrics for ${USERNAME}: mergedPrs=${stats.mergedPrCount}, allTime=${stats.allTimeContributions}, streak=${stats.streak.current}d/${stats.streak.longest}d, years=${stats.yearlyCalendars.map((y) => `${y.year}:${y.totalContributions}`).join(",")}`,
  );
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});

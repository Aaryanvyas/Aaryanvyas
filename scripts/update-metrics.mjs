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

const HEAT_COLORS = {
  0: { fill: "#131129", stroke: "#221e42", opacity: "0.9" },
  1: { fill: "#3b1d6e", stroke: "#5b21b6", opacity: "1" },
  2: { fill: "#7c3aed", stroke: "#8b5cf6", opacity: "1" },
  3: { fill: "#d946ef", stroke: "#e879f9", opacity: "1" },
  4: { fill: "#00f0ff", stroke: "#67e8f9", opacity: "1" },
};

function renderCommitsSvg(stats) {
  const width = 850;
  const headerH = 84;
  const cardPadX = 24;
  const panelW = width - cardPadX * 2;
  const cell = 10.5;
  const gap = 2.8;
  const step = cell + gap;
  const gridLeft = cardPadX + 18;
  const yearPanelH = 152;
  const yearGap = 14;
  const years = stats.yearlyCalendars;
  const footerH = 44;
  const height = headerH + years.length * yearPanelH + Math.max(0, years.length - 1) * yearGap + footerH;
  const maxYearTotal = Math.max(...years.map((y) => y.totalContributions), 1);

  const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const waveRules = Array.from({ length: 8 }, (_, idx) => {
    const delay = (idx * 0.28).toFixed(2);
    return `.w${idx} { animation: tileWave 3.2s ease-in-out ${delay}s infinite; }`;
  }).join("\n    ");

  const yearSections = years
    .map((yr, yrIdx) => {
      const top = headerH + yrIdx * (yearPanelH + yearGap);
      const isCurrentYear = yrIdx === 0;
      const barMaxW = 190;
      const barW = Math.max(12, Math.round((yr.totalContributions / maxYearTotal) * barMaxW));

      const weeks = yr.weeks.slice(-53);
      const seenMonths = new Set();
      const monthLabels = [];
      const tiles = [];

      weeks.forEach((week, colIdx) => {
        const x = gridLeft + colIdx * step;
        const days = week.contributionDays ?? [];
        const firstDay = days[0];
        if (firstDay) {
          const m = Number(firstDay.date.slice(5, 7)) - 1;
          const label = monthNames[m];
          if (label && !seenMonths.has(label) && colIdx < weeks.length - 1) {
            seenMonths.add(label);
            monthLabels.push(
              `<text x="${x.toFixed(1)}" y="${top + 48}" fill="#64748b" font-family="ui-monospace, monospace" font-size="9.5">${label}</text>`,
            );
          }
        }

        days.forEach((day) => {
          const weekday = new Date(`${day.date}T00:00:00Z`).getUTCDay();
          const y = top + 55 + weekday * step;
          const level = heatLevel(day.contributionCount, yr.maxDayCount);
          const palette = HEAT_COLORS[level];
          const cls = level > 0 ? `class="w${colIdx % 8}"` : "";
          const glow = level === 4 ? ' filter="url(#cyanTileGlow)"' : "";
          tiles.push(
            `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${cell}" height="${cell}" rx="2.5" fill="${palette.fill}" fill-opacity="${palette.opacity}" stroke="${palette.stroke}" stroke-width="0.6" ${cls}${glow}><title>${escXml(day.date)}: ${day.contributionCount} contribution(s)</title></rect>`,
          );
        });
      });

      const yearBadgeFill = isCurrentYear ? "url(#neonGrad)" : "#1e1b4b";
      const yearBadgeStroke = isCurrentYear ? "#00f0ff" : "#6d28d9";
      const yearTextFill = isCurrentYear ? "#06020f" : "#e2e8f0";

      return `
  <g>
    <rect x="${cardPadX}" y="${top}" width="${panelW}" height="${yearPanelH}" rx="12" fill="#0b0718" fill-opacity="0.92" stroke="${isCurrentYear ? "#00f0ff" : "#a855f7"}" stroke-opacity="${isCurrentYear ? "0.45" : "0.28"}" />
    <rect x="${cardPadX + 14}" y="${top + 11}" width="58" height="22" rx="6" fill="${yearBadgeFill}" stroke="${yearBadgeStroke}" stroke-opacity="0.7" />
    <text x="${cardPadX + 43}" y="${top + 26}" text-anchor="middle" fill="${yearTextFill}" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="12" font-weight="800">${yr.year}</text>

    <text x="${cardPadX + 84}" y="${top + 26}" fill="#e2e8f0" font-family="ui-sans-serif, system-ui, sans-serif" font-size="13" font-weight="700">${fmtNum(yr.totalContributions)} contributions</text>
    <text x="${cardPadX + 235}" y="${top + 26}" fill="#94a3b8" font-family="ui-monospace, monospace" font-size="11">${fmtNum(yr.commits)} commits · ${fmtNum(yr.prs)} PRs · ${yr.activeDays} active days · peak ${yr.maxDayCount}/day</text>

    <rect x="${width - cardPadX - barMaxW - 14}" y="${top + 18}" width="${barMaxW}" height="8" rx="4" fill="#171330" />
    <rect x="${width - cardPadX - barMaxW - 14}" y="${top + 18}" width="${barW}" height="8" rx="4" fill="url(#neonGrad)" class="bar-pulse" />

    ${monthLabels.join("")}
    ${tiles.join("")}
  </g>`;
    })
    .join("");

  const legendX = width - cardPadX - 132;
  const legendY = height - 25;
  const legendBoxes = [0, 1, 2, 3, 4]
    .map(
      (lvl, idx) =>
        `<rect x="${legendX + 34 + idx * 14}" y="${legendY - 9}" width="10" height="10" rx="2.5" fill="${HEAT_COLORS[lvl].fill}" stroke="${HEAT_COLORS[lvl].stroke}" stroke-width="0.6" />`,
    )
    .join("");

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">
  <defs>
    <linearGradient id="neonGrad" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#00f0ff" />
      <stop offset="50%" stop-color="#a855f7" />
      <stop offset="100%" stop-color="#ff007f" />
    </linearGradient>
    <linearGradient id="sheenGrad" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#00f0ff" stop-opacity="0" />
      <stop offset="50%" stop-color="#ffffff" stop-opacity="0.65" />
      <stop offset="100%" stop-color="#ff007f" stop-opacity="0" />
    </linearGradient>
    <pattern id="dotGrid" width="24" height="24" patternUnits="userSpaceOnUse">
      <circle cx="2" cy="2" r="1" fill="#a855f7" fill-opacity="0.14" />
    </pattern>
    <filter id="orbBlur" x="-50%" y="-50%" width="200%" height="200%">
      <feGaussianBlur stdDeviation="42" />
    </filter>
    <filter id="cyanTileGlow" x="-40%" y="-40%" width="180%" height="180%">
      <feGaussianBlur stdDeviation="1.6" result="b" />
      <feMerge>
        <feMergeNode in="b" />
        <feMergeNode in="SourceGraphic" />
      </feMerge>
    </filter>
    <clipPath id="cardClip">
      <rect x="0" y="0" width="${width}" height="${height}" rx="14" />
    </clipPath>
  </defs>
  <style>
    @keyframes tileWave {
      0%, 100% { fill-opacity: 0.78; }
      50% { fill-opacity: 1; }
    }
    @keyframes orbFloat {
      0%, 100% { opacity: 0.22; }
      50% { opacity: 0.42; }
    }
    @keyframes sweep {
      0% { transform: translateX(-220px); }
      100% { transform: translateX(960px); }
    }
    @keyframes barPulse {
      0%, 100% { opacity: 0.85; }
      50% { opacity: 1; }
    }
    .orb { animation: orbFloat 5.5s ease-in-out infinite; }
    .sheen { animation: sweep 5.2s linear infinite; }
    .bar-pulse { animation: barPulse 3s ease-in-out infinite; }
    ${waveRules}
  </style>

  <g clip-path="url(#cardClip)">
    <rect width="${width}" height="${height}" fill="#06020f" />
    <rect width="${width}" height="${height}" fill="url(#dotGrid)" />
    <circle cx="130" cy="70" r="140" fill="#a855f7" filter="url(#orbBlur)" class="orb" />
    <circle cx="720" cy="${height - 80}" r="150" fill="#00f0ff" filter="url(#orbBlur)" class="orb" />
    <rect x="0" y="0" width="${width}" height="3" fill="url(#neonGrad)" />
    <rect x="0" y="0" width="180" height="3" fill="url(#sheenGrad)" class="sheen" />
  </g>
  <rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="14" fill="none" stroke="#a855f7" stroke-opacity="0.55" />

  <text x="26" y="34" fill="#ffffff" font-family="ui-sans-serif, system-ui, -apple-system, sans-serif" font-size="18" font-weight="800" letter-spacing="0.4">Yearwise Commit Matrix</text>
  <rect x="242" y="19" width="52" height="20" rx="10" fill="#091f2c" stroke="#00f0ff" stroke-opacity="0.7" />
  <circle cx="254" cy="29" r="3.5" fill="#00f0ff">
    <animate attributeName="opacity" values="1;0.25;1" dur="1.8s" repeatCount="indefinite" />
  </circle>
  <text x="263" y="33" fill="#00f0ff" font-family="ui-monospace, monospace" font-size="10" font-weight="700">LIVE</text>
  <text x="26" y="56" fill="#94a3b8" font-family="ui-monospace, monospace" font-size="11.5">All-time ${fmtNum(stats.allTimeContributions)} contributions (${years[years.length - 1]?.year ?? ""}–${years[0]?.year ?? ""}) · Peak ${fmtNum(stats.allTimePeakCount)}/day (${escXml(fmtDateLabel(stats.allTimePeakDate))})</text>

  <rect x="${width - 216}" y="20" width="192" height="28" rx="8" fill="#120b24" stroke="#a855f7" stroke-opacity="0.45" />
  <text x="${width - 120}" y="38" text-anchor="middle" fill="#e2e8f0" font-family="ui-monospace, monospace" font-size="11" font-weight="700">${fmtNum(stats.mergedPrCount)} Merged PRs · ${stats.streak.current}d Streak</text>

  ${yearSections}

  <text x="26" y="${legendY}" fill="#64748b" font-family="ui-monospace, monospace" font-size="10">Animated yearwise GitHub calendar · Auto-synced via GitHub Actions (${escXml(stats.updatedDate)})</text>
  <text x="${legendX}" y="${legendY}" fill="#64748b" font-family="ui-monospace, monospace" font-size="10">Less</text>
  ${legendBoxes}
  <text x="${legendX + 108}" y="${legendY}" fill="#64748b" font-family="ui-monospace, monospace" font-size="10">More</text>
</svg>
`;
}

function renderOverviewSvg(stats) {
  const rows = [
    { label: "Total Stars Earned", value: fmtNum(stats.totalStars), color: "#00f0ff" },
    { label: "Merged Pull Requests", value: fmtNum(stats.mergedPrCount), color: "#ff007f" },
    { label: "All-Time Contributions", value: fmtNum(stats.allTimeContributions), color: "#a855f7" },
    { label: "12m Commits / PRs / Reviews", value: `${fmtNum(stats.commits)} / ${fmtNum(stats.prs)} / ${fmtNum(stats.reviews)}`, color: "#34d399" },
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
    <linearGradient id="sheenOv" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#ffffff" stop-opacity="0" />
      <stop offset="50%" stop-color="#ffffff" stop-opacity="0.7" />
      <stop offset="100%" stop-color="#ffffff" stop-opacity="0" />
    </linearGradient>
    <filter id="glowOv" x="-50%" y="-50%" width="200%" height="200%">
      <feGaussianBlur stdDeviation="30" />
    </filter>
    <clipPath id="clipOv"><rect width="415" height="230" rx="12" /></clipPath>
  </defs>
  <style>
    @keyframes sweepOv { 0% { transform: translateX(-140px); } 100% { transform: translateX(480px); } }
    .sheenOv { animation: sweepOv 4.8s linear infinite; }
  </style>
  <g clip-path="url(#clipOv)">
    <rect width="415" height="230" fill="#06020f" />
    <circle cx="350" cy="30" r="80" fill="#a855f7" opacity="0.22" filter="url(#glowOv)" />
    <rect x="0" y="0" width="415" height="3" fill="url(#accent)" />
    <rect x="0" y="0" width="120" height="3" fill="url(#sheenOv)" class="sheenOv" />
  </g>
  <rect x="0.5" y="0.5" width="414" height="229" rx="12" fill="none" stroke="#a855f7" stroke-opacity="0.6" />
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
    <clipPath id="cardLangClip">
      <rect width="415" height="230" rx="12" />
    </clipPath>
    <filter id="glowLang" x="-50%" y="-50%" width="200%" height="200%">
      <feGaussianBlur stdDeviation="30" />
    </filter>
  </defs>
  <g clip-path="url(#cardLangClip)">
    <rect width="415" height="230" fill="#06020f" />
    <circle cx="65" cy="195" r="75" fill="#00f0ff" opacity="0.16" filter="url(#glowLang)" />
    <rect x="0" y="0" width="415" height="3" fill="url(#accentLang)" />
  </g>
  <rect x="0.5" y="0.5" width="414" height="229" rx="12" fill="none" stroke="#a855f7" stroke-opacity="0.6" />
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
  <rect x="0.5" y="0.5" width="849" height="154" rx="12" fill="#06020f" stroke="#a855f7" stroke-opacity="0.6" />
  <rect x="0" y="0" width="850" height="3" rx="2" fill="url(#accentStreak)" />

  <text x="142" y="54" text-anchor="middle" fill="#e2e8f0" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="28" font-weight="800">${fmtNum(stats.allTimeContributions)}</text>
  <text x="142" y="84" text-anchor="middle" fill="#a855f7" font-family="ui-sans-serif, system-ui, sans-serif" font-size="14" font-weight="600">All-Time Contributions</text>
  <text x="142" y="108" text-anchor="middle" fill="#94a3b8" font-family="ui-monospace, monospace" font-size="11">${stats.yearlyCalendars[stats.yearlyCalendars.length - 1]?.year ?? ""} – ${stats.yearlyCalendars[0]?.year ?? ""}</text>

  <line x1="283" y1="24" x2="283" y2="130" stroke="#a855f7" stroke-opacity="0.28" />

  <circle cx="425" cy="48" r="24" fill="none" stroke="#ff007f" stroke-width="2.5" stroke-opacity="0.75">
    <animate attributeName="r" values="23;26;23" dur="2.8s" repeatCount="indefinite" />
    <animate attributeName="stroke-opacity" values="0.9;0.4;0.9" dur="2.8s" repeatCount="indefinite" />
  </circle>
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

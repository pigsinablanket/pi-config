#!/usr/bin/env node

// NixOS Wiki Search — queries wiki.nixos.org via MediaWiki API
// Usage: ./wiki.js "query" [--num 10] [--page TITLE] [--sections] [--info]

const WIKI_API = process.env.WIKI_API_URL || "https://wiki.nixos.org/w/api.php";

// --- CLI parsing ---

function parseArgs(argv) {
    const args = {
        query: "",
        num: 10,
        page: "",
        sections: false,
        info: false,
        wikitext: false,
    };

    let i = 0;
    while (i < argv.length) {
        const arg = argv[i];
        if (arg === "--num" && i + 1 < argv.length) {
            args.num = parseInt(argv[++i], 10) || 10;
        } else if (arg === "--page" && i + 1 < argv.length) {
            args.page = argv[++i];
        } else if (arg === "--sections") {
            args.sections = true;
        } else if (arg === "--info") {
            args.info = true;
        } else if (arg === "--wikitext" || arg === "--wt") {
            args.wikitext = true;
        } else if (!arg.startsWith("-")) {
            args.query = args.query ? args.query + " " + arg : arg;
        }
        i++;
    }

    return args;
}

// --- HTTP ---

async function apiQuery(params) {
    const url = new URL(WIKI_API);
    url.searchParams.set("format", "json");
    for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== null) {
            url.searchParams.set(key, String(value));
        }
    }

    const res = await fetch(url);
    if (!res.ok) {
        throw new Error(`Wiki API ${res.status}: ${res.statusText}`);
    }
    return res.json();
}

// --- Helpers ---

function stripHtml(html) {
    if (!html) return "";
    return html
        .replace(/<[^>]*>/g, "")
        .replace(/&nbsp;/g, " ")
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&#39;/g, "'")
        .replace(/&quot;/g, '"')
        .trim();
}

function truncate(str, max = 120) {
    if (!str) return "";
    return str.length > max ? str.slice(0, max) + "…" : str;
}

function formatSize(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatTimestamp(ts) {
    if (!ts) return "";
    // Handle both ISO 8601 (2026-05-19T16:00:18Z) and MW format (2026-05-19 16:00:18Z)
    const normalized = ts.includes("T") ? ts : ts.replace(/ /, "T");
    const d = new Date(normalized.endsWith("Z") ? normalized : normalized + "Z");
    if (isNaN(d.getTime())) return ts;
    return d.toLocaleDateString("en-US", { year: "numeric", month: "short", day: "numeric" });
}

function wikiUrl(title) {
    return `https://wiki.nixos.org/wiki/${encodeURIComponent(title.replace(/ /g, "_"))}`;
}

// --- Search ---

async function searchWiki(query, limit) {
    const data = await apiQuery({
        action: "query",
        list: "search",
        srsearch: query,
        srnamespace: 0,
        srlimit: limit,
        srprop: "wordcount|snippet|timestamp|size",
        srinfo: "totalhits",
        srwhat: "text",
    });

    const results = data.query?.search || [];
    const totalHits = data.query?.searchinfo?.totalhits || results.length;

    return { results, totalHits };
}

// --- Page info ---

async function getPageInfo(title) {
    const data = await apiQuery({
        action: "query",
        titles: title,
        prop: "pageprops|categories|revisions|extracts",
        rvprop: "timestamp|user|size",
        rvlimit: 1,
        exintro: true,
        explaintext: true,
        redirects: true,
    });

    const pages = data.query?.pages || {};
    const pageId = Object.keys(pages)[0];
    if (!pageId || pageId === "-1") {
        return null;
    }

    const page = pages[pageId];
    const revision = page.revisions?.[0] || {};
    const cats = (page.categories || []).map((c) => c.title.replace("Category:", ""));
    const desc = page.pageprops?.description || "";
    const extract = page.extract || "";

    return {
        title: page.title,
        pageid: page.pageid,
        size: revision.size || page.missing ? 0 : 0,
        lastEdit: revision.timestamp || "",
        lastEditor: revision.user || "",
        description: desc,
        extract: extract,
        categories: cats,
    };
}

// --- Page sections ---

async function getSections(title) {
    const data = await apiQuery({
        action: "parse",
        page: title,
        prop: "sections",
    });

    return data.parse?.sections || [];
}

// --- Page wikitext ---

async function getWikitext(title) {
    const data = await apiQuery({
        action: "parse",
        page: title,
        prop: "wikitext",
    });

    return data.parse?.wikitext?.["*"] || "";
}

// --- Formatters ---

function formatSearchResult(result, idx) {
    const title = result.title;
    const wordcount = result.wordcount;
    const size = result.size;
    const timestamp = result.timestamp;
    const snippet = stripHtml(result.snippet || "");

    const meta = `${wordcount} words, ${formatSize(size)}, edited ${formatTimestamp(timestamp)}`;
    const lines = [`[${idx}] ${title}`, `    ${meta}`];

    if (snippet) {
        lines.push(`    ${truncate(snippet, 180)}`);
    }

    lines.push(`    ${wikiUrl(title)}`);
    return lines.join("\n");
}

function formatPageInfo(info) {
    if (!info) return "Page not found.";

    const lines = [
        `${info.title}`,
        `${wikiUrl(info.title)}`,
        ``,
    ];

    if (info.description) {
        lines.push(`Description:`);
        // Word-wrap the description
        const desc = info.description;
        const maxWidth = 80;
        let remaining = desc;
        while (remaining.length > 0) {
            if (remaining.length <= maxWidth) {
                lines.push(`  ${remaining}`);
                break;
            }
            const breakPoint = remaining.lastIndexOf(" ", maxWidth);
            if (breakPoint > 0) {
                lines.push(`  ${remaining.slice(0, breakPoint)}`);
                remaining = remaining.slice(breakPoint + 1);
            } else {
                lines.push(`  ${remaining.slice(0, maxWidth)}`);
                remaining = remaining.slice(maxWidth);
            }
        }
        lines.push("");
    }

    if (info.lastEdit) {
        lines.push(`Last edited: ${formatTimestamp(info.lastEdit)} by ${info.lastEditor}`);
    }

    if (info.categories.length > 0) {
        lines.push(`Categories: ${info.categories.join(", ")}`);
    }

    return lines.join("\n");
}

function formatSections(sections) {
    if (sections.length === 0) return "  (no sections)";

    const lines = ["  Sections:"];
    for (const section of sections) {
        const indent = "    " + "  ".repeat(section.toclevel);
        const anchor = section.anchor;
        lines.push(`${indent}• ${section.line}  #${anchor}`);
    }
    return lines.join("\n");
}

// --- Main ---

async function main() {
    const args = parseArgs(process.argv.slice(2));

    if (args.query === "--help" || args.query === "-h" || (!args.query && !args.page)) {
        console.log(`NixOS Wiki Search — query wiki.nixos.org

Usage:
  ./wiki.js "search query" [options]      Search the wiki
  ./wiki.js --page "Page Title" [options]  Get page details

Options:
  --num N           Max results (default: 10)
  --page TITLE      Look up a specific page by title
  --sections        Show page sections (table of contents)
  --info            Show page info (description, categories, last edit)
  --wikitext        Show raw wikitext source

Examples:
  ./wiki.js "wireguard vpn"
  ./wiki.js "neovim" --num 5
  ./wiki.js --page "Neovim" --sections
  ./wiki.js --page "Neovim" --info
  ./wiki.js --page "Neovim" --info --sections
  ./wiki.js --page "Neovim" --wikitext`);
        process.exit(args.query === "--help" || args.query === "-h" ? 0 : 1);
    }

    // --page mode: show page details
    if (args.page) {
        const title = args.page;

        if (args.info || (!args.sections && !args.wikitext)) {
            const info = await getPageInfo(title);
            console.log(formatPageInfo(info));
            console.log();
        }

        if (args.sections) {
            const sections = await getSections(title);
            console.log(formatSections(sections));
            console.log();
        }

        if (args.wikitext) {
            const wikitext = await getWikitext(title);
            console.log(wikitext);
        }
        return;
    }

    // Search mode
    if (!args.query) return;

    const { results, totalHits } = await searchWiki(args.query, args.num);

    if (results.length === 0) {
        console.log(`No results for '${args.query}'`);
        return;
    }

    console.log(`${results.length} result${results.length !== 1 ? "s" : ""} (of ${totalHits} total) for '${args.query}'\n`);

    for (let i = 0; i < results.length; i++) {
        if (i > 0) console.log();
        console.log(formatSearchResult(results[i], i + 1));
    }
}

main().catch((err) => {
    console.error(`Error: ${err.message}`);
    process.exit(1);
});

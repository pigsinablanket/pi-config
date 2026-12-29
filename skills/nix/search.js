#!/usr/bin/env node

// Nix Search Skill — queries search.nixos.org Elasticsearch backend
// Usage: ./search.js "query" [--type packages|options|all] [--num 10] [--channel unstable]

const ES_URL = process.env.NIX_ES_URL || "https://nixos-search-7-1733963800.us-east-1.bonsaisearch.net";
const ES_USER = process.env.NIX_ES_USER || "aWVSALXpZv";
const ES_PASS = process.env.NIX_ES_PASS || "X8gPHnzL52wFEekuxsfQ9cSh";
const DEFAULT_SCHEMA_VERSION = process.env.NIX_ES_SCHEMA || "48";
const DEFAULT_CHANNEL = process.env.NIX_ES_CHANNEL || "unstable";

// --- CLI parsing ---

function parseArgs(argv) {
    const args = {
        query: "",
        type: "packages",
        num: 10,
        channel: "unstable",
        fetch: false,
    };

    let i = 0;
    while (i < argv.length) {
        const arg = argv[i];
        if (arg === "--type" && i + 1 < argv.length) {
            args.type = argv[++i];
        } else if (arg === "--num" && i + 1 < argv.length) {
            args.num = parseInt(argv[++i], 10) || 10;
        } else if (arg === "--channel" && i + 1 < argv.length) {
            args.channel = argv[++i];
        } else if (arg === "--fetch") {
            args.fetch = true;
        } else if (!arg.startsWith("-")) {
            args.query = args.query ? args.query + " " + arg : arg;
        }
        i++;
    }

    return args;
}

// --- Elasticsearch query builders ---

function dashUnderscoreVariants(word) {
    const variants = new Set([
        word.replace(/_/g, "-"),
        word.replace(/-/g, "_"),
        word,
    ]);
    return [...variants];
}

function buildPackageQuery(query, size) {
    const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
    const [negativeWords, positiveWords] = words.reduce(
        ([neg, pos], w) => (w.startsWith("-") ? [[...neg, w.slice(1)], pos] : [neg, [...pos, w]]),
        [[], []]
    );

    const mainFields = ["package_attr_name"];
    const allFields = [
        { field: "package_attr_name", boost: 9.0 },
        { field: "package_programs", boost: 9.0 },
        { field: "package_pname", boost: 6.0 },
        { field: "package_description", boost: 1.3 },
        { field: "package_longDescription", boost: 1.0 },
        { field: "flake_name", boost: 0.5 },
    ];

    // Build expanded field list with boosts and wildcard subfields
    const expandedFields = allFields.flatMap(
        ({ field, boost }) => [
            `${field}^${boost}`,
            `${field}.*^${(boost * 0.6).toFixed(1)}`,
        ]
    );

    // Wildcard queries for each word on main fields
    const wildcardQueries = positiveWords.flatMap((word) =>
        dashUnderscoreVariants(word).flatMap((variant) =>
            mainFields.map((field) => ({
                wildcard: {
                    [field]: {
                        value: `*${variant}*`,
                        case_insensitive: true,
                    },
                },
            }))
        )
    );

    const mustClauses = [];

    if (positiveWords.length > 0) {
        mustClauses.push({
            dis_max: {
                tie_breaker: 0.7,
                queries: [
                    {
                        multi_match: {
                            type: "cross_fields",
                            query: positiveWords.join(" "),
                            analyzer: "whitespace",
                            auto_generate_synonyms_phrase_query: false,
                            operator: "and",
                            _name: `multi_match_${positiveWords.join("_")}`,
                            fields: expandedFields,
                        },
                    },
                    ...wildcardQueries,
                ],
            },
        });
    }

    const mustNotClauses = negativeWords.flatMap((word) =>
        dashUnderscoreVariants(word).flatMap((variant) =>
            mainFields.map((field) => ({
                wildcard: {
                    [field]: {
                        value: `*${variant}*`,
                        case_insensitive: true,
                    },
                },
            }))
        )
    );

    return {
        from: 0,
        size,
        sort: [
            { _score: "desc" },
            { package_attr_name: "asc" },
            { package_pversion: "asc" },
        ],
        query: {
            bool: {
                filter: [{ term: { type: { value: "package", _name: "filter_packages" } } }],
                must_not: mustNotClauses.length > 0 ? mustNotClauses : undefined,
                must: mustClauses.length > 0 ? mustClauses : undefined,
            },
        },
    };
}

function buildOptionQuery(query, size) {
    const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
    const [negativeWords, positiveWords] = words.reduce(
        ([neg, pos], w) => (w.startsWith("-") ? [[...neg, w.slice(1)], pos] : [neg, [...pos, w]]),
        [[], []]
    );

    const mainFields = ["option_name", "option_name_query"];
    const allFields = [
        { field: "option_name", boost: 6.0 },
        { field: "option_name_query", boost: 6.0 },
        { field: "option_description", boost: 1.0 },
        { field: "flake_name", boost: 0.5 },
        { field: "service_package", boost: 3.0 },
        { field: "service_packages", boost: 3.0 },
    ];

    const expandedFields = allFields.flatMap(
        ({ field, boost }) => [
            `${field}^${boost}`,
            `${field}.*^${(boost * 0.6).toFixed(1)}`,
        ]
    );

    const wildcardQueries = positiveWords.flatMap((word) =>
        dashUnderscoreVariants(word).flatMap((variant) =>
            mainFields.map((field) => ({
                wildcard: {
                    [field]: {
                        value: `*${variant}*`,
                        case_insensitive: true,
                    },
                },
            }))
        )
    );

    const mustClauses = [];

    if (positiveWords.length > 0) {
        mustClauses.push({
            dis_max: {
                tie_breaker: 0.7,
                queries: [
                    {
                        multi_match: {
                            type: "cross_fields",
                            query: positiveWords.join(" "),
                            analyzer: "whitespace",
                            auto_generate_synonyms_phrase_query: false,
                            operator: "and",
                            _name: `multi_match_${positiveWords.join("_")}`,
                            fields: expandedFields,
                        },
                    },
                    ...wildcardQueries,
                ],
            },
        });
    }

    const mustNotClauses = negativeWords.flatMap((word) =>
        dashUnderscoreVariants(word).flatMap((variant) =>
            mainFields.map((field) => ({
                wildcard: {
                    [field]: {
                        value: `*${variant}*`,
                        case_insensitive: true,
                    },
                },
            }))
        )
    );

    return {
        from: 0,
        size,
        sort: [{ _score: "desc" }, { option_name: "asc" }],
        query: {
            bool: {
                filter: [
                    {
                        terms: {
                            type: ["option", "service", "home-manager-option"],
                            _name: "filter_options",
                        },
                    },
                ],
                must_not: mustNotClauses.length > 0 ? mustNotClauses : undefined,
                must: mustClauses.length > 0 ? mustClauses : undefined,
            },
        },
    };
}

// --- Channel to GitHub branch mapping ---

function channelToBranch(channel) {
    if (channel === "unstable") return "master";
    // e.g. "25.11" → "release-25.11"
    if (/^\d+\.\d+$/.test(channel)) return `release-${channel}`;
    return channel;
}

// --- Source fetching ---

function sanitizeAttr(attr) {
    return attr.replace(/[^a-zA-Z0-9._-]/g, "_");
}

function parsePosition(position) {
    // Format: "pkgs/by-name/he/hello/package.nix:57" or just "pkgs/..."
    if (!position) return null;
    const colonIdx = position.lastIndexOf(":");
    const filePath = colonIdx > 0 ? position.slice(0, colonIdx) : position;
    const lineNum = colonIdx > 0 ? parseInt(position.slice(colonIdx + 1), 10) : null;
    return { filePath, lineNum };
}

async function fetchSource(position, channel, attr) {
    const parsed = parsePosition(position);
    if (!parsed) return null;

    const branch = channelToBranch(channel);
    const url = `https://raw.githubusercontent.com/NixOS/nixpkgs/${branch}/${parsed.filePath}`;
    const safeName = sanitizeAttr(attr);
    const outputPath = `/tmp/nix-${safeName}.nix`;

    const res = await fetch(url);
    if (!res.ok) {
        return { error: `HTTP ${res.status} fetching ${url}` };
    }

    const text = await res.text();
    const fs = await import("fs");
    fs.writeFileSync(outputPath, text);

    return { path: outputPath, line: parsed.lineNum, totalLines: text.split("\n").length };
}

// --- Result formatters ---

function stripHtml(html) {
    if (!html) return "";
    return html.replace(/<[^>]*>/g, "").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#39;/g, "'").replace(/&quot;/g, '"').trim();
}

function formatPackage(item, idx) {
    const s = item._source;
    const name = s.package_pname || "?";
    const version = s.package_pversion ? ` ${s.package_pversion}` : "";
    const desc = s.package_description ? `\n    ${stripHtml(s.package_description).split("\n")[0]}` : "";
    const attr = s.package_attr_name;
    const systems = s.package_platforms
        ? s.package_platforms.filter((p) => ["x86_64-linux", "aarch64-linux", "x86_64-darwin", "aarch64-darwin"].includes(p))
        : [];

    const header = `[${idx}] ${name}${version}`;
    const body = desc ? `${header}${desc}` : header;
    const meta = systems.length > 0 ? `    Attr: ${attr} | Systems: ${systems.join(" ")}` : `    Attr: ${attr}`;

    // Source line
    const lines = [body, meta];

    if (s.package_position) {
        lines.push(`    Source: ${s.package_position}`);
    } else if (s.flake_resolved?.url) {
        lines.push(`    Flake: ${s.flake_resolved.url}`);
    }

    if (s.package_homepage?.[0]) {
        lines.push(`    Homepage: ${s.package_homepage[0]}`);
    }

    return lines.join("\n");
}

function truncate(str, max = 120) {
    if (!str) return "";
    return str.length > max ? str.slice(0, max) + "…" : str;
}

function formatOption(item, idx) {
    const s = item._source;
    const name = s.option_name;
    const type_ = s.option_type ? ` | Type: ${s.option_type}` : "";
    const default_ = s.option_default ? ` | Default: ${truncate(s.option_default, 80)}` : "";
    const desc = s.option_description ? truncate(stripHtml(s.option_description).split("\n")[0], 150) : "";

    const header = `[${idx}] ${name}${type_}${default_}`;
    return desc ? `${header}\n    ${desc}` : header;
}

// --- HTTP ---

async function search(query, body) {
    const channel = query.channel || DEFAULT_CHANNEL;
    // Alias format: latest-{schema-version}-nixos-{channel}
    const index = `latest-${DEFAULT_SCHEMA_VERSION}-nixos-${channel}`;

    const url = `${ES_URL}/${index}/_search`;
    const auth = "Basic " + btoa(`${ES_USER}:${ES_PASS}`);

    const res = await fetch(url, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Authorization: auth,
        },
        body: JSON.stringify(body),
    });

    if (!res.ok) {
        const text = await res.text();
        throw new Error(`ES ${res.status}: ${text.slice(0, 300)}`);
    }

    return res.json();
}

// --- Main ---

async function main() {
    const args = parseArgs(process.argv.slice(2));

    if (args.query === "--help" || args.query === "-h" || !args.query) {
        console.log(`Nix Search — query search.nixos.org Elasticsearch backend

Usage: ./search.js "query" [options]

Options:
  --type packages|options|all   Search type (default: packages)
  --num N                       Max results (default: 10)
  --channel CHANNEL             NixOS channel (default: unstable)
  --fetch                       Download source .nix files to /tmp

Examples:
  ./search.js "hello"
  ./search.js "nginx" --type packages
  ./search.js "networking.firewall" --type options
  ./search.js "docker" --type all --num 5
  ./search.js "wireguard" --channel 25.11
  ./search.js "hello" --fetch`);
        process.exit(args.query === "--help" || args.query === "-h" ? 0 : 1);
    }

    const results = [];

    if (args.type === "packages" || args.type === "all") {
        const body = buildPackageQuery(args.query, args.num);
        const data = await search(args, body);
        const hits = data.hits?.hits || [];
        hits.forEach((h, i) => results.push({ type: "package", item: h, idx: i + 1 }));
        console.log(`${hits.length} package${hits.length !== 1 ? "s" : ""} (query: '${args.query}')`);
        if (hits.length === 0) {
            console.log("  (no results)");
        }
    }

    if (args.type === "options" || args.type === "all") {
        const body = buildOptionQuery(args.query, args.num);
        const data = await search(args, body);
        const hits = data.hits?.hits || [];
        hits.forEach((h, i) => results.push({ type: "option", item: h, idx: i + 1 }));
        console.log(`${hits.length} option${hits.length !== 1 ? "s" : ""} (query: '${args.query}')`);
        if (hits.length === 0) {
            console.log("  (no results)");
        }
    }

    // Print results
    results.forEach(({ type, item, idx }) => {
        console.log(type === "package" ? formatPackage(item, idx) : formatOption(item, idx));
        console.log();
    });

    // Fetch sources if requested
    if (args.fetch && (args.type === "packages" || args.type === "all")) {
        const fetchPromises = results
            .filter((r) => r.type === "package")
            .map(async ({ item }) => {
                const s = item._source;
                if (!s.package_position) {
                    console.log(`  ⏭  ${s.package_attr_name}: no source position`);
                    return;
                }
                const info = await fetchSource(s.package_position, args.channel, s.package_attr_name);
                if (info?.error) {
                    console.log(`  ✗  ${s.package_attr_name}: ${info.error}`);
                } else if (info) {
                    console.log(`  ✓  ${s.package_attr_name} → ${info.path} (${info.totalLines} lines${info.line ? `, match at :${info.line}` : ""})`);
                }
            });
        await Promise.all(fetchPromises);
    }
}

main().catch((err) => {
    console.error(`Error: ${err.message}`);
    process.exit(1);
});

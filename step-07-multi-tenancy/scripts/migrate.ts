import fs from "node:fs";
import { neon } from "@neondatabase/serverless";

function readDevVar(key: string): string | undefined {
  if (process.env[key]) return process.env[key]!.trim();
  if (!fs.existsSync(".dev.vars")) return undefined;
  const match = fs
    .readFileSync(".dev.vars", "utf8")
    .match(new RegExp(`^${key}=(.+)$`, "m"));
  return match?.[1]?.trim().replace(/^["']|["']$/g, "");
}

function splitSqlStatements(sqlText: string): string[] {
  const statements: string[] = [];
  let current = "";
  let dollarTag: string | null = null;

  for (let i = 0; i < sqlText.length; i++) {
    if (sqlText[i] === "$") {
      const rest = sqlText.slice(i);
      const tagMatch = rest.match(/^\$([A-Za-z0-9_]*)\$/);
      if (tagMatch) {
        const tag = tagMatch[0];
        if (dollarTag === null) {
          dollarTag = tag;
        } else if (dollarTag === tag) {
          dollarTag = null;
        }
        current += tag;
        i += tag.length - 1;
        continue;
      }
    }

    if (sqlText[i] === ";" && dollarTag === null) {
      const trimmed = current.trim();
      if (trimmed) statements.push(trimmed);
      current = "";
      continue;
    }

    current += sqlText[i];
  }

  const tail = current.trim();
  if (tail) statements.push(tail);
  return statements;
}

const MIGRATIONS = [
  "db/migrations/001_staging_flat_sales.sql",
  "db/migrations/002_normalize_1nf_2nf_3nf.sql",
  "db/migrations/003_rls_and_least_privilege.sql",
  "db/migrations/004_company_settings.sql",
];

async function migrateDatabase(label: string, url: string) {
  console.log(`\n=== Migrating [${label}] ===`);
  const sql = neon(url);

  for (const file of MIGRATIONS) {
    const content = fs.readFileSync(file, "utf8");
    const statements = splitSqlStatements(content);
    for (const stmt of statements) {
      await sql.query(stmt);
    }
    console.log(`  Applied ${file}`);
  }
}

async function main() {
  const sharedUrl = readDevVar("ADMIN_DATABASE_URL") ?? readDevVar("DATABASE_URL");
  const enterpriseUrl = readDevVar("ENTERPRISE_DATABASE_URL");

  if (!sharedUrl) {
    throw new Error("Missing ADMIN_DATABASE_URL or DATABASE_URL in environment or .dev.vars");
  }

  const targets: Array<{ label: string; url: string }> = [
    { label: "shared-db", url: sharedUrl },
  ];

  if (enterpriseUrl) {
    targets.push({ label: "enterprise-db", url: enterpriseUrl });
  } else {
    console.warn(
      "Warning: ENTERPRISE_DATABASE_URL not set; migrating shared-db only."
    );
  }

  for (const target of targets) {
    await migrateDatabase(target.label, target.url);
  }

  console.log("\nAll tenant database migrations complete.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
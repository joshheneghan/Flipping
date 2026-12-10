// Privileged (host-side) handlers for the flipping management app.
//
// The Taxes spreadsheet sync used to hand the sheet read to a background
// agent task, which ran the Google Sheets CLI and reported the rows back
// through applyTaxesSync. That handoff failed silently in production more
// than once: the refresh status showed an attempt with no error and no
// result, and the app's mirror of the spreadsheet stayed empty. Reading
// the sheet is a plain subprocess call, so it lives here instead: the
// syncTaxesSheet action calls this handler directly, gets the raw Sheets
// values JSON back, and saves the mirror in the same request — no agent
// task, no file handoff, nothing that can vanish without an error.
//
// Writes (added 9 Dec 2026, on Josh's confirmed write rules): the only
// writer is writeItemToSpreadsheet, which appends ONE Bought item Josh
// has approved (identification + price) to the Listings tab — inserting a
// fresh row just before the sheet's Total row when there's no blank row
// to use, so the Total row and its SUM formulas stay at the bottom. The
// row insert inherits the row above (formulas included); the values
// write fills only the item's own columns and leaves the sheet's
// formula columns (eBay/Vinted title + description, Days Since Listing,
// Total) to the sheet. A template-formula read exists as a fallback for
// rows where the inherited formulas didn't land.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  definePrivilegedContracts,
  definePrivilegedHandlers,
  z,
} from "@hatch/space-sdk";

export const Privileged = definePrivilegedContracts({
  readTaxesListings: {
    request: z.object({
      spreadsheetId: z.string().min(1).max(200),
      range: z.string().min(1).max(200),
    }),
    response: z.object({
      // Raw CLI stdout, unparsed, so the action's own parser decides
      // what counts as data.
      json: z.string().max(100_000_000),
    }),
    timeoutMs: 120_000,
  },
  getTaxesSpreadsheetMeta: {
    request: z.object({
      spreadsheetId: z.string().min(1).max(200),
    }),
    response: z.object({
      // Raw CLI stdout, unparsed, so the action's own parser decides
      // what counts as data.
      json: z.string().max(100_000_000),
    }),
    timeoutMs: 60_000,
  },
  insertTaxesListingsRow: {
    request: z.object({
      spreadsheetId: z.string().min(1).max(200),
      // Google sheet IDs are arbitrary int32s — the Listings tab's is
      // 513,073,918, so any cap below int32 max rejects the real sheet.
      sheetId: z.number().int().min(0).max(2_147_483_647),
      // 0-based row index the new row is inserted at (it pushes the row
      // currently there — the Total row — one down).
      startIndex: z.number().int().min(0).max(100_000),
    }),
    response: z.object({
      // Raw CLI stdout, unparsed, so the action's own parser decides
      // what counts as data.
      json: z.string().max(100_000_000),
    }),
    timeoutMs: 60_000,
  },
  writeTaxesListingsValues: {
    request: z.object({
      spreadsheetId: z.string().min(1).max(200),
      range: z.string().min(1).max(200),
      // The values grid as a JSON string: [[cell, ...]] with string /
      // number / boolean cells; null cells are skipped by the Sheets API,
      // which is how the write leaves formula columns untouched.
      valuesJson: z.string().min(2).max(5_000_000),
    }),
    response: z.object({
      // Raw CLI stdout, unparsed, so the action's own parser decides
      // what counts as data.
      json: z.string().max(100_000_000),
    }),
    timeoutMs: 60_000,
  },
  readTaxesRowFormulas: {
    request: z.object({
      spreadsheetId: z.string().min(1).max(200),
      range: z.string().min(1).max(200),
    }),
    response: z.object({
      // Raw CLI stdout, unparsed, so the action's own parser decides
      // what counts as data.
      json: z.string().max(100_000_000),
    }),
    timeoutMs: 60_000,
  },
  // One read-only call to Josh's V27 eBay backend (a Netlify Functions
  // site that holds the Vault 27 eBay connection). The action passes the
  // backend URL and API key from the app's server-side settings; the key
  // goes out only as the bearer header on this one HTTPS request and is
  // never logged or returned. Only the backend's allowlisted read
  // actions (health / listings / offers / orders) are reachable through
  // it. "listings" is the live-listings read the backend builds by
  // enumerating inventory SKUs and reading offers per SKU, merged with
  // the Trading API's active listings; "offers" is kept only as the
  // backend's legacy alias for the same action.
  callEbayBackend: {
    request: z.object({
      baseUrl: z.string().min(1).max(500),
      apiKey: z.string().min(1).max(500),
      action: z.enum(["health", "listings", "offers", "orders"]),
      limit: z.number().int().min(1).max(50),
      offset: z.number().int().min(0).max(10000),
    }),
    response: z.object({
      status: z.number().int(),
      // Raw response body, unparsed, so the action's own parser decides
      // what counts as data.
      body: z.string().max(20_000_000),
    }),
    timeoutMs: 60_000,
  },
});

const execFileAsync = promisify(execFile);
const CLI = "/opt/hatch/bin/hatch_gws_cli";

async function runCli(args: string[]): Promise<{ json: string }> {
  try {
    const { stdout } = await execFileAsync(CLI, args, {
      maxBuffer: 64 * 1024 * 1024,
      timeout: 110_000,
    });
    return { json: stdout };
  } catch (e) {
    // Surface the Sheets API's own reason, not a bare exit code: the CLI
    // prints the API error body as JSON on stdout and a one-line
    // "error[api]: …" summary on stderr. The actions show this detail to
    // Josh, so a failed write says WHY it failed instead of inviting a
    // blind retry.
    const err = e as {
      stdout?: unknown;
      stderr?: unknown;
      message?: unknown;
    };
    let detail = "";
    if (typeof err.stdout === "string" && err.stdout.trim() !== "") {
      try {
        const parsed = JSON.parse(err.stdout) as {
          error?: { message?: unknown };
        } | null;
        if (typeof parsed?.error?.message === "string") {
          detail = parsed.error.message;
        }
      } catch {
        // stdout wasn't the JSON error body — fall through to stderr.
      }
    }
    if (detail === "" && typeof err.stderr === "string") {
      const lines = err.stderr
        .split("\n")
        .map((s) => s.trim())
        .filter((s) => s !== "");
      const last = lines[lines.length - 1];
      if (last) detail = last.replace(/^error(\[[^\]]*\])?:\s*/, "");
    }
    if (detail === "" && typeof err.message === "string") {
      detail = err.message;
    }
    if (detail === "") detail = "unknown error";
    throw new Error(`Google Sheets said: ${detail}`);
  }
}

export default definePrivilegedHandlers(Privileged, {
  readTaxesListings: async ({ spreadsheetId, range }) => {
    return await runCli([
      "sheets",
      "spreadsheets",
      "values",
      "get",
      "--params",
      JSON.stringify({ spreadsheetId, range }),
    ]);
  },

  getTaxesSpreadsheetMeta: async ({ spreadsheetId }) => {
    return await runCli([
      "sheets",
      "spreadsheets",
      "get",
      "--params",
      JSON.stringify({
        spreadsheetId,
        fields: "sheets(properties(sheetId,title))",
      }),
    ]);
  },

  insertTaxesListingsRow: async ({ spreadsheetId, sheetId, startIndex }) => {
    return await runCli([
      "sheets",
      "spreadsheets",
      "batchUpdate",
      "--params",
      JSON.stringify({ spreadsheetId }),
      "--json",
      JSON.stringify({
        requests: [
          {
            insertDimension: {
              range: {
                sheetId,
                dimension: "ROWS",
                startIndex,
                endIndex: startIndex + 1,
              },
              inheritFromBefore: true,
            },
          },
        ],
      }),
    ]);
  },

  writeTaxesListingsValues: async ({ spreadsheetId, range, valuesJson }) => {
    const values: unknown = JSON.parse(valuesJson);
    return await runCli([
      "sheets",
      "spreadsheets",
      "values",
      "update",
      "--params",
      JSON.stringify({ spreadsheetId, range, valueInputOption: "USER_ENTERED" }),
      "--json",
      JSON.stringify({ range, majorDimension: "ROWS", values }),
    ]);
  },

  readTaxesRowFormulas: async ({ spreadsheetId, range }) => {
    return await runCli([
      "sheets",
      "spreadsheets",
      "get",
      "--params",
      JSON.stringify({
        spreadsheetId,
        ranges: range,
        fields: "sheets(data(rowData(values(userEnteredValue))))",
      }),
    ]);
  },

  callEbayBackend: async ({ baseUrl, apiKey, action, limit, offset }) => {
    const base = baseUrl.replace(/\/+$/, "");
    const url = `${base}/api?action=${encodeURIComponent(action)}&limit=${limit}&offset=${offset}`;
    let res: Response;
    try {
      res = await fetch(url, {
        method: "GET",
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(50_000),
      });
    } catch (e) {
      throw new Error(
        `Couldn't reach the eBay backend at ${base} — ${(e as Error)?.message ?? "network error"}. Check the backend URL in the eBay sync settings.`,
      );
    }
    const body = await res.text();
    return { status: res.status, body };
  },
});

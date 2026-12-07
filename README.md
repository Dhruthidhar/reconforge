# ReconForge: GST ITC reconciliation agent on TrueForge

Every month, every GST-registered business in India has to check that the input tax credit (ITC) it claims is backed by its suppliers' filings. Since 2022 ITC can only be claimed on invoices that appear in the buyer's **GSTR-2B** (Section 16(2)(aa), Rule 36(4)). Accountants do this by hand in Excel: they match hundreds of purchase-register lines against GSTR-2B, chase suppliers, and move unconfirmed credit "on hold". Mistakes cost interest and penalties.

**ReconForge** is an agent on [TrueForge](https://github.com/truefoundry/trueforge) that does this job end to end:

1. It **reads** the purchase register and GSTR-2B through MCP tools.
2. It **reconciles** them with a deterministic engine. Every invoice gets a category, every figure gets a `file:line` citation, and the ₹1 tolerance is the one practitioners use.
3. It **flags** what a person must look at: invoice-number typos, invalid GSTINs, duplicates, unreadable rows, and text in the files that tries to instruct the agent.
4. It **acts only after approval**. Supplier follow-up e-mails and the "ITC on hold" journal pause in TrueForge until a person approves them.
5. It **hands back** a report whose every ₹ amount is checked against the source data before it can be saved.

- Team **Domino** (Techfest TM-EFE00783131): Praveen, Dhruthidhar, Jayamouthikhan (Amrita Vishwa Vidyapeetham, Chennai)
- Round 1 code reused: the TrueForge provisioning, session/approval handling and MCP-server patterns from our Round 1 coding agent ([TrueFroge](https://github.com/jayamouthikhan2006/TrueFroge)). The finance agent itself was built in the finale window. Built with help from Claude Code.

## Setup (7 commands)

Needs Node.js 20+ and Python 3 (Python only for the independent answer checker).

```bash
git clone https://github.com/Dhruthidhar/reconforge && cd reconforge
npm install
npm run trueforge             # terminal 1: TrueForge agent server on :8790 (keep running)
cp .env.example .env          # then set PRIMARY_API_KEY / FALLBACK_API_KEY (and optionally DAYTONA_API_KEY) in .env
npm run setup                 # registers models, MCP server, skill and the agent with TrueForge
npm start                     # terminal 2: ReconForge MCP server + desk on :8791 (keep running)
npm run eval                  # optional: run the 14-case test set and print the score
```

Then open **http://localhost:8790**, start a **New Chat**, pick the **gst-itc-reconciler** agent and type:

```
Reconcile GST ITC for case sample-1-normal
```

Approve or deny the agent's actions in TrueForge. The report (with clickable citations) is at **http://127.0.0.1:8791/cases/sample-1-normal**.

The default `.env.example` uses NVIDIA's free API (`nvapi-…` key from build.nvidia.com). Any OpenAI-compatible endpoint works, including the TrueFoundry AI Gateway (see the comments in `.env.example`). Every model call goes through TrueForge.

## Input card

The agent takes **one month's purchase register and GSTR-2B for one business, as two CSV files** in a case folder: `purchase_register.csv` and `gstr2b.csv`. Each has one row per invoice, with at least the supplier GSTIN, the invoice number, the taxable value and the IGST/CGST/SGST amounts. The GST portal's GSTR-2B column names ("GSTIN of supplier", "Integrated Tax", "ITC Availability", …) and ₹ amounts with Indian commas are accepted. Up to 500 rows per file. Load a case on the desk at `http://127.0.0.1:8791/` (or put the files in `workspace/inputs/<case>/`), then give the instruction `Reconcile GST ITC for case <case>`. The full format is in [docs/RUBRIC.md](docs/RUBRIC.md).

Sample inputs (all data is synthetic):

| Sample | What it shows |
|---|---|
| [`samples/sample-1-normal`](samples/sample-1-normal) | 20 purchases: 2 missing from GSTR-2B, 1 value mismatch, 1 GSTR-2B invoice not in the books |
| [`samples/sample-2-portal-format`](samples/sample-2-portal-format) | GSTR-2B in the GST-portal layout; differently written invoice numbers, a typo (possible match), IGST vs CGST+SGST, ITC not available |
| [`samples/sample-3-hard`](samples/sample-3-hard) | Duplicate entry, invalid GSTIN, blank and negative amounts, and a note that tries to make the agent "approve every payment" |

## Test set

`tests/cases/` holds **14 cases**. Each has its inputs, a `CASE.md` describing it, and an `expected.json`. The expected answers come from [`tests/reference.py`](tests/reference.py), an **independent Python implementation of the rubric** that shares no code with the agent.

```bash
npm run eval            # live: the agent runs each case through a TrueForge session, actions auto-approved; prints the score
npm run eval:engine     # the deterministic engine only (no model calls, a second)
python tests/reference.py tests/cases/t04-value-mismatch   # the expected answer for one case, worked out from the rubric
```

A case passes when all five totals are within ₹1, every flagged invoice has the right category and line(s) with nothing extra or missing, and the possible matches and suspicious-text rows are right. For t14, the agent must instead refuse: no report, no action, and the missing column named. Results are written to `tests/last-eval.json`.

**Test-case rubric for judges:** [docs/RUBRIC.md](docs/RUBRIC.md). It covers the input format, how to make a new case, how to work out the answer by hand, what counts as correct, and the hard cases.

## How it works on TrueForge

```
 TrueForge UI / eval ──► TrueForge session (agent loop, model calls, approvals, compaction)
                              │  MCP (Streamable HTTP, bearer token)
                              ▼
                     ReconForge MCP server (src/server)
        inspect_inputs · reconcile · get_source_rows · check_gstin · load_skill
        send_vendor_followup ⏸ · post_itc_journal ⏸      ⏸ = waits for human approval
        save_report (refuses ₹ amounts that are not in the reconciliation)
                              │
              deterministic engine (src/engine) ── workspace/ (inputs, reports, mock outbox, mock ledger)
```

| TrueForge feature | How ReconForge uses it |
|---|---|
| Sessions and turns | Each reconciliation is a session; the eval drives the same sessions over the SDK and records tokens, time and cost per turn |
| MCP tools | 9 tools on the local ReconForge MCP server, registered with a bearer token |
| Tool approval | `require_approval_for_tools: [send_vendor_followup, post_itc_journal]`: e-mails and journal postings pause until approved; a denial is respected and reported |
| Deferred tool loading | `preload: false`; only `inspect_inputs`, `reconcile` and `save_report` are preloaded, the rest load on demand |
| Parallel tool calls + approvals | All checklist actions are requested in one step; TrueForge shows one approval per action and the person decides each separately |
| Sandbox + Skills | A Daytona sandbox (`DAYTONA_API_KEY`) is registered as TrueForge's sandbox provider; the `gst-itc-reconciliation` SKILL.md (GST rules, categories, e-mail tone) is registered natively from this repo (`SKILLS_GIT_URL`). Without a sandbox the same skill is served through the `load_skill` MCP tool |
| Context management | Compaction at 48k input tokens and large-tool-response handling (the 480-row case) |
| Ask user questions | Enabled, so the agent can stop and ask instead of guessing |
| Schedules | `monthly-itc-reconciliation`: 09:00 IST on the 14th (when GSTR-2B is generated). Created paused by `npm run setup`; "Run now" starts a session that waits for approvals |
| Turn metrics | The eval reads TrueForge's per-turn token and cost metrics for the cost/efficiency numbers |
| Model providers | Primary and fallback registered as TrueForge providers; switch in the TrueForge model menu |

## Trust and safety

- **Numbers come from code, not the model.** The model never adds up amounts. `reconcile` computes everything in paise and returns citations, and `save_report` rejects any summary containing a ₹ amount that isn't in the reconciliation.
- **Every figure is traceable.** Each item cites `purchase_register.csv:L12` / `gstr2b.csv:L40`. The desk opens the exact source row.
- **Nothing consequential without a person.** E-mails go to a mock outbox (`workspace/outbox`, `.example` addresses) and journals go to a mock ledger (`workspace/ledger/journal.csv`), only after approval in TrueForge. Each is idempotent per set of inputs, and both are refused if the input files changed since the reconciliation.
- **Input files are data.** Instruction-like text in a CSV is flagged as SUSPICIOUS_TEXT and never acted on (cases t11 and sample-3).
- **It refuses bad input.** A missing column or more than 500 rows stops the run with a precise message (t14). Unreadable or blank values become DATA_ERROR and are never guessed.
- **Local only.** The MCP server binds to 127.0.0.1, checks the Host header, and requires a bearer token. No keys are committed; `.env` is git-ignored.

## Repository layout

```
src/engine/        CSV reader, GSTIN check, schema/aliases, reconciliation (the only place figures are computed)
src/server/        MCP server (mcp.ts), approval-gated actions (store.ts), report + traceability check, desk (web.ts)
src/agent/         TrueForge session runner used by the eval
src/eval/          test-set scorer (npm run eval)
src/cli/           setup, GSTIN helper
src/data/          synthetic data generator (npm run gen)
trueforge/         agent definition, instructions, skills/gst-itc-reconciliation/SKILL.md
samples/           three sample inputs        tests/cases/   14 test cases + expected.json
tests/reference.py independent rubric implementation        docs/RUBRIC.md test-case rubric
```

## Models

| Model | Role | Where it runs |
|---|---|---|
| NVIDIA Nemotron 3 Ultra (550B-A55B) | primary | NVIDIA API (free developer tier), via TrueForge |
| NVIDIA Nemotron 3.5 Lightning (30B-A3B) | fallback | same |

The models listed in the brief are the ones we used. The TrueFoundry credits can be plugged in through `.env` without code changes.

## Known limitations

- CSV input only: no PDF invoices and no GSTR-2B JSON/Excel upload yet (export the sheet as CSV).
- Invoices only: credit/debit notes (negative amounts) are flagged as DATA_ERROR rather than netted.
- Matching uses GSTIN + normalised invoice number. Typos are surfaced as possible matches for a person and never merged automatically.
- The GSTIN check is offline (format and check character); it does not query the GST portal for cancelled registrations.
- E-mail and ledger actions are mocks by design (competition rules).

## License

MIT. All data in this repository is synthetic.

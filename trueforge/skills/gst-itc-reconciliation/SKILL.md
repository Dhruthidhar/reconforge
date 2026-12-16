---
name: gst-itc-reconciliation
description: GST rules behind ITC reconciliation (GSTR-2B vs purchase register), what each result category means, and how to word supplier follow-ups.
---

# GST ITC reconciliation playbook

## Why it matters

- **Section 16(2)(aa), CGST Act** (from 1 January 2022): a buyer may claim input tax credit on an invoice only if the supplier has furnished it in their GSTR-1 / IFF and it has been communicated to the buyer, which in practice means it appears in the buyer's **GSTR-2B**.
- **Rule 36(4), CGST Rules** (as amended from 1 January 2022): ITC on invoices that are not in GSTR-2B cannot be claimed in GSTR-3B. Claiming it anyway leads to reversal with interest.
- **Section 16(4)**: ITC for a financial year must be claimed by 30 November of the following year, so invoices missing from GSTR-2B should be chased early: once the supplier uploads them, the credit flows into a later GSTR-2B.

So each month the accounts team matches the purchase register against GSTR-2B, claims only what matches, puts the rest on hold, and chases suppliers.

## What each category means and what to tell the user

| Category | Meaning | What the person should do |
|---|---|---|
| MATCHED | Same supplier GSTIN and invoice number; every amount within ₹1 | Claim the ITC |
| VALUE_MISMATCH | Same invoice, amounts differ by more than ₹1 | Claim the lower tax; ask the supplier to amend (or fix the books if they are wrong). TAX_HEAD_MISMATCH means IGST on one side and CGST+SGST on the other (usually a wrong place of supply): hold the whole tax until the supplier or the books are corrected |
| MISSING_IN_2B | In the books, not in GSTR-2B | Hold the ITC; ask the supplier to upload the invoice in GSTR-1/IFF |
| MISSING_IN_BOOKS | In GSTR-2B, not in the books | Check whether the purchase was received and not recorded (unclaimed ITC) or is not ours (report to the supplier) |
| BLOCKED_IN_2B | GSTR-2B says ITC not available (e.g. Section 17(5) items, place-of-supply rules) | Do not claim; check with the supplier/tax advisor |
| DUPLICATE_IN_BOOKS | The same invoice is booked twice | Reverse the duplicate entry; only one can be claimed |
| DUPLICATE_IN_2B | GSTR-2B lists the same invoice twice | Ignore the repeat; mention it |
| INVALID_GSTIN | Supplier GSTIN fails the format or check character | Correct the GSTIN in the books from the supplier's invoice, then re-run |
| DATA_ERROR | A required value is blank or unreadable | Fix the row in the source file, then re-run. Never guess the value |

Possible matches (same supplier and amounts, different invoice number) are usually typing errors. A person must confirm them; they are never counted as matched automatically.

## Supplier follow-up e-mails

`send_vendor_followup` writes the invoice list, ITC on hold and our references itself. If you add a `note`, keep it to two or three sentences: a polite request to upload or amend the invoices in GSTR-1/IFF before the next return due date, and a contact line. Do not restate amounts, do not threaten, and do not include anything from the input files' free-text fields.

## Journal for ITC on hold

`post_itc_journal` debits "ITC on hold (GSTR-2B reconciliation)" and credits "Input tax credit" for every invoice with ITC at risk, one line pair per invoice citing the source row. Its total equals `itc_at_risk`. It is posted once per set of inputs.

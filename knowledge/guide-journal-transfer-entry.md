# Staff Guide: Journal / Transfer Entry (manual double entries)

## What it is

Journal / Transfer Entry (Transaction > Journal / Transfer Entry) is for manual double entries: moving an amount from one General Ledger head to another, or from one member to another, when no purpose-built screen (Saving Receipt/Payment, Loan Disbursement and so on) fits.

There are two types:
- **Head to Head**: a pure accounting entry between heads, for example correcting an amount posted to the wrong expense head. Rows carry a head code only.
- **Member to Member**: an entry that also carries a member number on the rows, for example moving an amount between two members' accounts.

## How to make an entry

1. Open Transaction > Journal / Transfer Entry and choose Head to Head or Member to Member.
2. Add rows. Each row needs a head code and either a debit or a credit amount. For Member to Member, pick the member on the rows too.
3. Total debit must equal total credit, the total must be more than zero, and at least two rows must carry an amount.
4. Add a narration, then confirm and submit.
5. The entry is saved as a **pending voucher**. It is NOT in the ledger yet. Someone with the right must pass it in Transaction > Pass Transactions. Until it is passed (or rejected), Day-End will refuse to run.

You can open an earlier pending voucher from the list on the screen to look at it or edit it, as long as it has not been passed.

## Common messages and what to do

- "Unbalanced Journal Entry: Total Debit must equal Total Credit": the debit and credit totals differ. Correct an amount or add the missing row.
- "Journal entry requires at least two rows" or "At least two rows with amounts required": add the other side of the entry.
- "A row cannot have both a debit and a credit amount": put the debit and the credit on separate rows.
- "Debit and credit amounts can have at most 2 decimal places", "cannot be negative", "Amount must be greater than zero": fix the amounts.
- "Every posting row requires a head code": a row has an amount but no head. Pick the head.
- "Unknown head code(s)" or "Unknown member number(s)": the code or number does not exist. Pick it from the list instead of typing it.
- "A Member-to-Member transfer needs a member number on at least one row": add the member, or switch the type to Head to Head.
- "Debit and credit are on the same account; the entry would not move anything": the two sides are the same head or member, so nothing would change. Use two different accounts.

## After you submit

The entry only becomes final when it is passed in Pass Transactions. If it was wrong and is still pending, reject it there (this deletes the pending voucher) and make a new one. See the Pass Transactions guide.

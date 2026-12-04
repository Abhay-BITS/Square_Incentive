# Incentive rules: context

Business rules the calculation engines follow (`frontend/src/lib/t0t1/engine-t0t1.js`,
`frontend/src/lib/t2t3/engine-t2t3.js`) and the PDFs show (`backend/Pdf/`). Each rule was
checked against the Beats input files. Read this before changing a calculation.

## T1 share on team deals (T0/T1)

Team deals normally pay ₹0 on a T0/T1 statement. The exception is a **T1**, on team deals that
Beats pays them for (Beats' `Payable` on that team-deal row is above 0).

1. Take the T0's deal and work it out at a **flat 5% of its revenue**. The 40% part above
   target does not apply here.
   - Provisional share = 5% × deal revenue
   - Confirmed share = 5% × confirmed contribution (deal revenue; for a Logged In deal,
     revenue × collection %)
2. Pay that deal with the usual deal rules: the higher of the 25% Focus advance on the
   provisional share, or the collection % (50% minimum; MCF at actual collection) on the
   confirmed share.
3. **The T1 gets 25% of that deal payable.** Cash is 80% of it, as for every deal.
4. The T0's own statement does not change (they keep the 5% + 40% rule).

Which deals qualify: only those where Beats' own `Payable` on the T1's team-deal row is above 0.
A T1's other team deals still pay ₹0. In November 2026 a blanket rule would have paid about 70
more team deals that Beats pays nothing on, so the selector matters.

Example (illustrative figures): a Confirmed Focus team deal of ₹10,00,000, 50% collected.
5% × ₹10,00,000 = ₹50,000; 50% × ₹50,000 = ₹25,000; 25% × ₹25,000 = ₹6,250 for the T1;
cash 80% = ₹5,000.

Checked on the November 2026 file: all three T1 cases match Beats' FY payable and Due to the
paise.

The statement shows these deals as "T1 team share" in the per-deal table and adds a step,
"Team deal incentive (T1 share)", with the working for each deal.

## MCF deals

Beats pays an MCF deal as **5% × revenue × actual collection %**, with the RM's share already
inside the revenue.

- No 50% collection minimum on MCF deals.
- The share percentage is not applied again (PNLSHARE and other share-coded deals keep the
  share rule).

Example (illustrative figures): a PARTIALLY COLLECTED MCF deal of ₹20,000 at 90% collection
pays 5% × ₹20,000 × 90% = ₹900, cash 80% = ₹720.

## Reaching a target

A pool's target is reached when **revenue ÷ YTD cost, rounded to 2 decimals**, is at least the
multiple (T0/T1 5×, T2 4×, T3 3×). So 2.996× counts as 3×; 2.994× does not.

A near-miss (reached only after rounding) earns the low rate on **actual revenue** (5%, or the
team's below-target rate), never the target-based amount. No extra money.

## Due and ESOP

- **Due (cash) = 80% × FY payable + Prior Period payable − Already Paid.** The 80/20 split
  happens before Already Paid is taken off; Prior Period amounts are cash only.
- **ESOP for a Dollar Day = 25% of the cash paid that Dollar Day** (cash is 80%, ESOP 20% of
  what is paid out). Held, negative or nil Due means ESOP ₹0. The year's 20% accrual appears
  only in the Breakup table.

## Holds

- T0/T1: the Due is paid only with a CRM-approved deal in the current or previous month.
- T2/T3: the Due is held while the person is on PIP.
- Either hold adds a bold "Note -" line under "Incentive Held" (steady performance every month).

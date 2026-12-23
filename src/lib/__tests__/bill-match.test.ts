// Every bill, merchant and amount here is invented.
import { describe, expect, it } from "vitest";
import { coveredByRecorded, findRepeats, suggestMatches, tokens, type MatchBill, type MatchTxn } from "../bill-match";

const bill = (over: Partial<MatchBill> = {}): MatchBill => ({
  lineItemId: "electric",
  year: 2026,
  month: 11,
  name: "Electric",
  kind: "BILL",
  dueDay: 14,
  budgetedCents: 17_240,
  ...over,
});
const txn = (over: Partial<MatchTxn> = {}): MatchTxn => ({
  id: "t1",
  postedOn: "2026-11-12",
  amountCents: -16_892,
  merchant: "Community Electric Co-op",
  description: "COMMUNITY ELECTRIC CO-OP 0042",
  merchantKey: "k-electric",
  ...over,
});

describe("suggestMatches", () => {
  it("matches on a shared word, amount in range, date near the due day", () => {
    expect(suggestMatches([bill()], [txn()], new Map(), new Set())).toEqual([
      { lineItemId: "electric", year: 2026, month: 11, txnId: "t1", confidence: "high", reason: "name", amountCents: 16_892 },
    ]);
  });

  it("adds up same-day charges from the same place to pay one bill", () => {
    const savings = bill({ lineItemId: "savings", name: "Stash", dueDay: 23, budgetedCents: 3_500, category: "Coins" });
    const parts = [
      txn({ id: "a", postedOn: "2026-11-16", amountCents: -2_000, merchant: "Coin Vault", description: "COIN VAULT ACH", merchantKey: "k-coin" }),
      txn({ id: "b", postedOn: "2026-11-16", amountCents: -1_000, merchant: "Coin Vault", description: "COIN VAULT ACH", merchantKey: "k-coin" }),
      txn({ id: "c", postedOn: "2026-11-16", amountCents: -500, merchant: "Coin Vault", description: "COIN VAULT ACH", merchantKey: "k-coin", category: "Coins" }),
    ];
    const s = suggestMatches([savings], parts, new Map(), new Set());
    expect(s).toEqual([{ lineItemId: "savings", year: 2026, month: 11, txnId: "a", confidence: "medium", reason: "category", amountCents: 3_500, partIds: ["b", "c"] }]);
  });

  it("doesn't add up charges from different days or places", () => {
    const savings = bill({ lineItemId: "savings", name: "Stash", dueDay: 23, budgetedCents: 3_500, category: "Coins" });
    const s = suggestMatches(
      [savings],
      [
        txn({ id: "a", postedOn: "2026-11-16", amountCents: -2_000, merchantKey: "k-coin", category: "Coins" }),
        txn({ id: "b", postedOn: "2026-11-17", amountCents: -1_500, merchantKey: "k-coin", category: "Coins" }),
        txn({ id: "c", postedOn: "2026-11-16", amountCents: -1_500, merchantKey: "k-other", category: "Coins" }),
      ],
      new Map(),
      new Set(),
    );
    expect(s.every((x) => !x.partIds)).toBe(true);
  });

  it("never offers another merchant for a bill whose merchant is known, even at the exact amount", () => {
    const rules = new Map([["k-gym", new Set(["gym"])]]);
    const gym = bill({ lineItemId: "gym", name: "Lift Club", dueDay: 1, month: 12, budgetedCents: 6_300, category: "Fitness" });
    const s = suggestMatches([gym], [txn({ id: "groc", postedOn: "2026-11-30", amountCents: -6_278, merchant: "Corner Grocer", description: "CORNER GROCER 12", merchantKey: "k-groc", category: "Fitness" })], rules, new Set());
    expect(s).toEqual([]);
    const ok = suggestMatches([gym], [txn({ id: "g", postedOn: "2026-11-30", amountCents: -6_269, merchant: "Lift Club Downtown", merchantKey: "k-gym" })], rules, new Set());
    expect(ok[0]).toMatchObject({ txnId: "g", reason: "confirmed before" });
  });

  it("still offers the known merchant under a new name", () => {
    const rules = new Map([["k-old", new Set(["ins"])]]);
    const ins = bill({ lineItemId: "ins", name: "Auto Policy", dueDay: 30, month: 11, budgetedCents: 31_758, category: "Insurance", knownWords: ["shieldco"] });
    const s = suggestMatches([ins], [txn({ id: "new", postedOn: "2026-12-01", amountCents: -31_841, merchant: "Shieldco Check", merchantKey: "k-new" })], rules, new Set());
    expect(s[0]).toMatchObject({ txnId: "new", reason: "name", month: 11 });
  });

  it("doesn't take a new company named like the bill once the bill has a company (that's a switch)", () => {
    const rules = new Map([["k-old", new Set(["ins"])]]);
    const ins = bill({ lineItemId: "ins", name: "Auto Insurance", dueDay: 30, month: 11, budgetedCents: 31_758, knownWords: ["shieldco"] });
    const s = suggestMatches([ins], [txn({ id: "n", postedOn: "2026-12-01", amountCents: -28_910, merchant: "Roadway Insurance", merchantKey: "k-new" })], rules, new Set());
    expect(s).toEqual([]);
  });

  it("treats a new merchant name with the same bank description as the known merchant", () => {
    const rules = new Map([["k-old", new Set(["fee"])]]);
    const fee = bill({ lineItemId: "fee", name: "Northwind Card Fee", dueDay: 16, month: 12, budgetedCents: 4_500, knownTexts: ["northwind card annual fee"] });
    const t = txn({ id: "n", postedOn: "2026-12-16", amountCents: -4_500, merchant: "Northwind Fee", description: "NORTHWIND CARD ANNUAL FEE", merchantKey: "k-new" });
    expect(suggestMatches([fee], [t], rules, new Set())[0]).toMatchObject({ txnId: "n", reason: "confirmed before" });
    expect(suggestMatches([fee], [{ ...t, description: "NORTHWIND STORE 22" }], rules, new Set())).toEqual([]);
  });

  it("prefers one charge that fits over a total", () => {
    const s = suggestMatches(
      [bill()],
      [txn({ id: "one" }), txn({ id: "two", amountCents: -100 })],
      new Map(),
      new Set(),
    );
    expect(s[0]).toMatchObject({ txnId: "one" });
    expect(s[0].partIds).toBeUndefined();
  });

  it("uses a merchant confirmed before, even with no shared word", () => {
    const rules = new Map([["k-power", new Set(["electric"])]]);
    const s = suggestMatches([bill()], [txn({ merchant: "Regional Power", description: "RPWR", merchantKey: "k-power" })], rules, new Set());
    expect(s[0]?.reason).toBe("confirmed before");
  });

  it("matches a charge in the bill's category when the names share nothing and the amount varies", () => {
    const s = suggestMatches(
      [bill({ lineItemId: "health", name: "Health insurance", dueDay: 5, budgetedCents: 50_000, category: "Insurance" })],
      [txn({ postedOn: "2026-11-02", amountCents: -51_000, merchant: "Neighborly Care Sharing", description: "NEIGHBORLY CARE", merchantKey: "k-care", category: "Insurance" })],
      new Map(),
      new Set(),
    );
    expect(s[0]).toMatchObject({ lineItemId: "health", reason: "category" });
    const other = suggestMatches(
      [bill({ lineItemId: "health", name: "Health insurance", dueDay: 5, budgetedCents: 50_000, category: "Insurance" })],
      [txn({ postedOn: "2026-11-02", amountCents: -51_000, merchant: "Neighborly Care Sharing", description: "NEIGHBORLY CARE", merchantKey: "k-care", category: "Shopping" })],
      new Map(),
      new Set(),
    );
    expect(other).toEqual([]);
  });

  it("offers an exact amount alone as a medium match", () => {
    const s = suggestMatches([bill({ name: "Car loan", budgetedCents: 68_940 })], [txn({ amountCents: -68_940, merchant: "Transfer", description: "XFER OUT 0005" })], new Map(), new Set());
    expect(s[0]).toMatchObject({ confidence: "medium", reason: "exact amount" });
  });

  it("ignores wrong direction, far dates, out-of-range amounts and dismissed pairs", () => {
    expect(suggestMatches([bill()], [txn({ amountCents: 16_892 })], new Map(), new Set())).toEqual([]);
    expect(suggestMatches([bill()], [txn({ postedOn: "2026-10-01" })], new Map(), new Set())).toEqual([]);
    expect(suggestMatches([bill()], [txn({ amountCents: -40_000 })], new Map(), new Set())).toEqual([]);
    expect(suggestMatches([bill()], [txn()], new Map(), new Set(["electric:t1"]))).toEqual([]);
  });

  it("matches income to money in", () => {
    const s = suggestMatches([bill({ lineItemId: "pay", name: "Paycheck", kind: "INCOME", budgetedCents: 425_000, dueDay: 14 })], [txn({ amountCents: 425_000, merchant: "Payroll", description: "PAYROLL DIRECT DEP" })], new Map(), new Set());
    expect(s[0]).toMatchObject({ lineItemId: "pay", reason: "exact amount" });
  });

  it("gives each transaction to one bill and each bill one transaction", () => {
    const bills = [bill({ lineItemId: "a", name: "Gym", budgetedCents: 4_000 }), bill({ lineItemId: "b", name: "Gym", budgetedCents: 4_000, month: 11 })];
    const txns = [txn({ id: "x", merchant: "Gym", description: "GYM", amountCents: -4_000 })];
    expect(suggestMatches(bills, txns, new Map(), new Set())).toHaveLength(1);
  });

  it("pays the oldest unpaid month of a bill first", () => {
    const oct = bill({ lineItemId: "giving", name: "Giving", month: 10, dueDay: 25, budgetedCents: 20_000, overdue: true });
    const nov = bill({ lineItemId: "giving", name: "Giving", month: 11, dueDay: 25, budgetedCents: 20_000 });
    const t = txn({ id: "g", postedOn: "2026-11-02", amountCents: -20_000, merchant: "Giving", description: "GIVING" });
    expect(suggestMatches([nov, oct], [t], new Map(), new Set())).toEqual([
      expect.objectContaining({ lineItemId: "giving", month: 10, txnId: "g" }),
    ]);
  });

  it("matches an overdue bill well after its due day", () => {
    const late = bill({ month: 9, dueDay: 14, overdue: true });
    expect(suggestMatches([late], [txn({ postedOn: "2026-10-20" })], new Map(), new Set())).toHaveLength(1);
    expect(suggestMatches([{ ...late, overdue: false }], [txn({ postedOn: "2026-10-20" })], new Map(), new Set())).toEqual([]);
  });

  it("tokenizes without noise words or numbers", () => {
    expect([...tokens("ONLINE PAYMENT to Example Water 1234")]).toEqual(["example", "water"]);
  });
});

describe("coveredByRecorded", () => {
  const paid = { lineItemId: "giving", year: 2026, month: 10, amountCents: 20_000, paidOn: null, createdOn: "2026-11-05" };
  const t = txn({ id: "g", postedOn: "2026-11-02", amountCents: -20_000 });

  it("covers a late charge already recorded by hand for the month before", () => {
    expect([...coveredByRecorded([paid], [t])]).toEqual(["giving:g"]);
    expect([...coveredByRecorded([{ ...paid, createdOn: "2026-10-20", paidOn: "2026-10-31" }], [t])]).toEqual(["giving:g"]);
  });

  it("leaves other amounts and unrelated timing alone", () => {
    expect(coveredByRecorded([{ ...paid, amountCents: 25_000 }], [t]).size).toBe(0);
    expect(coveredByRecorded([{ ...paid, createdOn: "2026-10-01" }], [t]).size).toBe(0);
  });
});

describe("findRepeats", () => {
  const r = (postedOn: string, amountCents: number, merchantKey = "k") => ({ postedOn, amountCents, merchant: "StreamBox", merchantKey });

  it("finds a monthly charge at a steady amount and day", () => {
    expect(findRepeats([r("2026-08-09", -1_549), r("2026-09-09", -1_549), r("2026-10-10", -1_549), r("2026-11-09", -1_549)])).toEqual([
      { merchantKey: "k", merchant: "StreamBox", typicalCents: 1_549, typicalDay: 9, months: 4, lastOn: "2026-11-09" },
    ]);
  });

  it("skips scattered amounts, scattered days and too few months", () => {
    expect(findRepeats([r("2026-08-09", -1_000), r("2026-09-09", -3_000), r("2026-10-09", -1_000)])).toEqual([]);
    expect(findRepeats([r("2026-08-02", -1_000), r("2026-09-20", -1_000), r("2026-10-09", -1_000)])).toEqual([]);
    expect(findRepeats([r("2026-09-09", -1_000), r("2026-10-09", -1_000)])).toEqual([]);
  });
});

describe("a late payment", () => {
  it("pays the oldest unpaid month first, even weeks late", () => {
    const due = { lineItemId: "g", name: "Giving", dueDay: 1, budgetedCents: 50_000 };
    const open = [bill({ ...due, year: 2026, month: 10, overdue: true }), bill({ ...due, year: 2026, month: 11 })];
    const got = suggestMatches(open, [txn({ id: "late", postedOn: "2026-11-24", amountCents: -50_000, merchant: "Giving Fund", merchantKey: "k-giving" })], new Map([["k-giving", new Set(["g"])]]), new Set());
    expect(got.map((s) => [s.month, s.txnId])).toEqual([[10, "late"]]);
  });
});

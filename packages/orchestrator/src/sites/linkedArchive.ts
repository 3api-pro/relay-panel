import { ApiError } from "../auth/rbac.js";
const fields = {
  users: "email username role status quota balance source_group",
  groups: "name",
  channels: "name enabled credential platform type",
  plans: "name price currency days",
  subscriptions: "plan_ref start end status",
  tokens: "name enabled credential",
  bills: "currency amount created_at status",
  usage:
    "created_at actual_cost quota model model_name input_tokens output_tokens prompt_tokens completion_tokens",
  recharges: "created_at amount quota status",
};
const invalid = (): never => {
  throw new ApiError(400, "Invalid migration archive or unresolved reference");
};
type Row = Record<string, string | number | boolean>;
export function validateArchive(
  data: unknown,
  source: string,
  target: string,
  links: Map<string, { targetId: string; identity: string }>,
) {
  if (!data || typeof data !== "object" || Array.isArray(data))
    return invalid();
  const pack = data as Record<string, unknown>;
  if (
    pack.target !== target ||
    !Number.isSafeInteger(pack.quota_per_usd) ||
    Number(pack.quota_per_usd) <= 0 ||
    !pack.review ||
    Object.keys(pack.review).length ||
    Object.keys(pack).some(
      (k) =>
        ![
          "target",
          "quota_per_usd",
          "review",
          "requires",
          ...Object.keys(fields),
        ].includes(k),
    )
  )
    return invalid();
  const refs = new Map<string, Row>(),
    counts: Record<string, number> = {},
    mapped: Record<string, string> = {};
  const edges: Record<string, string> = {
    user_ref: "users",
    groups_ref: "groups",
    plan_ref: "plans",
    plans_ref: "plans",
    channels_ref: "channels",
    subscriptions_ref: "subscriptions",
    tokens_ref: "tokens",
  };
  const result: Record<string, unknown> = {
    target,
    quota_per_usd: pack.quota_per_usd,
  };
  for (const [kind, extra] of Object.entries(fields)) {
    const rows = pack[kind];
    if (!Array.isArray(rows) || rows.length > 20000) return invalid();
    counts[kind] = rows.length;
    const allowed = new Set([
      "source_ref",
      ...extra.split(" "),
      ...Object.keys(edges),
    ]);
    for (const item of rows) {
      if (!item || typeof item !== "object" || Array.isArray(item))
        return invalid();
      const r = item as Row,
        ref = r.source_ref;
      if (
        typeof ref !== "string" ||
        !ref.startsWith(source + ":" + kind + ":") ||
        !/^[1-9]\d{0,18}$/.test(ref.split(":").slice(2).join(":")) ||
        refs.has(ref)
      )
        return invalid();
      for (const [k, v] of Object.entries(r)) {
        if (
          !allowed.has(k) ||
          !["number", "string", "boolean"].includes(typeof v) ||
          String(v).length > 512 ||
          (typeof v === "number" && !Number.isSafeInteger(v))
        )
          return invalid();
        if (
          ["amount", "price", "quota", "balance", "actual_cost"].includes(k) &&
          !/^[-]?\d{1,20}(\.\d{1,12})?$/.test(String(v))
        )
          return invalid();
      }
      if (
        ["bills", "tokens", "subscriptions", "usage", "recharges"].includes(
          kind,
        ) &&
        !r.user_ref
      )
        return invalid();
      if (
        (kind === "subscriptions" && !r.plan_ref) ||
        (kind === "bills" && (!r.currency || r.amount === undefined)) ||
        (kind === "tokens" &&
          (r.enabled !== false || r.credential !== "reissue"))
      )
        return invalid();
      if (kind === "users" || kind === "channels") {
        const link = links.get(ref);
        const identity =
          kind === "channels"
            ? r.name
            : target === "newapi"
              ? r.username
              : r.email;
        if (
          !link ||
          typeof identity !== "string" ||
          link.identity !== identity.trim().toLowerCase()
        )
          return invalid();
        mapped[ref] = link.targetId;
      }
      refs.set(ref, r);
    }
    result[kind] = rows;
  }
  if (!refs.size) return invalid();
  for (const row of refs.values()) {
    for (const [k, kind] of Object.entries(edges)) {
      const ref = row[k];
      if (ref === undefined) continue;
      const parent = refs.get(String(ref));
      if (
        !parent ||
        !String(ref).startsWith(source + ":" + kind + ":") ||
        (parent.user_ref !== undefined && parent.user_ref !== row.user_ref)
      )
        return invalid();
    }
  }
  return { counts, content: { ...result, mapped } };
}

// Reconcile historical amounts without rounding, mixing states or issuing live credits.
export function reconcileBills(records: unknown) {
  if (!Array.isArray(records)) return invalid();
  const totals = new Map<
    string,
    { currency: string; status: string; units: bigint; count: number }
  >();
  for (const row of records as Row[]) {
    const currency = String(row.currency),
      status = String(row.status ?? "—");
    if (!/^[A-Z]{3}$/.test(currency)) return invalid();
    const key = JSON.stringify([currency, status]);
    const group = totals.get(key) ?? { currency, status, units: 0n, count: 0 };
    const [whole, fraction = ""] = String(row.amount).split(".");
    group.units += BigInt(whole + fraction.padEnd(12, "0"));
    group.count++;
    totals.set(key, group);
  }
  return [...totals.values()].map(({ currency, status, count, units }) => {
    const digits = (units < 0n ? -units : units).toString().padStart(13, "0");
    return {
      currency,
      status,
      count,
      amount:
        (units < 0n ? "-" : "") +
        digits.slice(0, -12) +
        "." +
        digits.slice(-12),
    };
  });
}

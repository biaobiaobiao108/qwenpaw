import { useEffect, useState } from "react";
import { Select, Spin, Button, Input, Switch } from "antd";
import { AppModal } from "../../../../components/ui/AppModal";
import { BookOpen, ChevronLeft, Pin, Search } from "lucide-react";
import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import {
  memoryFacts,
  memoryStorage,
  type Retention,
  type StorageStats,
  type Change,
  type MemoryFact,
} from "@/api/modules/memoryFacts";
import styles from "./MemoryCenter.module.less";

export function MemoryCenterButton({ agent }: { agent: string }) {
  const [open, setOpen] = useState(false);
  const { t } = useTranslation();
  return (
    <>
      <Button
        htmlType="button"
        icon={<BookOpen size={16} />}
        onClick={() => setOpen(true)}
      >
        {t("memoryCenter.title")}
      </Button>
      {open && <MemoryCenter agent={agent} close={() => setOpen(false)} />}
    </>
  );
}

const filters = [
  "all",
  "pending",
  "pinned",
  "longTerm",
  "expired",
  "related",
  "review",
] as const;
function matches(f: MemoryFact, filter: string) {
  if (filter === "review") return f.review;
  if (filter === "pending") return !!f.pending;
  if (filter === "related") return !!f.related.length;
  return filter === "all" || filter === f.status;
}

function MemoryCenter({ agent, close }: { agent: string; close: () => void }) {
  const { t } = useTranslation();
  const label = (key: string) => t("memoryCenter." + key);
  const [storage, setStorage] = useState(false);
  const [items, setItems] = useState<MemoryFact[]>([]);
  const [filter, setFilter] = useState("all");
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(true);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    const ctrl = new AbortController();
    setBusy(true);
    setError("");
    void memoryFacts
      .list(agent, ctrl.signal)
      .then((data) => {
        if (!ctrl.signal.aborted) setItems(data);
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setError(t("memoryCenter.loadError"));
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setBusy(false);
      });
    return () => ctrl.abort();
  }, [agent, reload, t]);
  const visible = items.filter(
    (f) =>
      matches(f, filter) &&
      [f.key, f.fact, ...f.tags, f.pending, f.source?.name ?? ""]
        .join(" ")
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  );
  const active = visible.find((f) => f.id === selected) ?? visible[0];
  async function change(item: MemoryFact, update: Change) {
    setBusy(true);
    setError("");
    try {
      const next = await memoryFacts.change(agent, item, update);
      setItems(next);
      if (update.action === "forget" || filter !== "all") setSelected("");
    } catch {
      setError(label("saveError"));
    } finally {
      setBusy(false);
    }
  }
  return (
    <AppModal
      open
      width={940}
      title={label("title")}
      onCancel={close}
      footer={null}
    >
      {error && (
        <div role="alert" className={styles.error}>
          {error}
          <Button onClick={() => setReload((n) => n + 1)}>
            {label("refresh")}
          </Button>
        </div>
      )}
      {storage && (
        <StoragePanel
          key={agent}
          agent={agent}
          close={() => {
            setStorage(false);
            setReload((n) => n + 1);
          }}
        />
      )}
      <div className={styles.grid} data-detail={Boolean(selected && active)}>
        <aside>
          <div className={styles.search}>
            <Button disabled={busy} onClick={() => setStorage(true)}>
              {label("storage")}
            </Button>
            <Input
              allowClear
              prefix={<Search size={16} />}
              value={query}
              placeholder={label("search")}
              aria-label={label("search")}
              onChange={(e) => {
                setQuery(e.target.value);
                setSelected("");
              }}
            />
            <Select
              aria-label={label("filter")}
              value={filter}
              onChange={(value) => {
                setFilter(value);
                setSelected("");
              }}
              options={filters.map((value) => ({
                value,
                label:
                  label(value) +
                  " · " +
                  items.filter((f) => matches(f, value)).length,
              }))}
            />
          </div>
          <div className={styles.list}>
            {busy && !items.length ? (
              <Spin />
            ) : !visible.length ? (
              <p>{label(items.length ? "noMatch" : "empty")}</p>
            ) : (
              visible.map((item) => (
                <button
                  type="button"
                  key={item.id}
                  aria-current={active?.id === item.id}
                  onClick={() => setSelected(item.id)}
                >
                  <strong>
                    {item.pinned && <Pin size={14} />}
                    {item.key}
                  </strong>
                  <span>{item.fact}</span>
                  <small>
                    {item.date} ·{" "}
                    {item.pending ? label("pending") : label(item.status)}
                  </small>
                </button>
              ))
            )}
          </div>
        </aside>
        <article>
          {active && (
            <>
              <button
                className={styles.back}
                type="button"
                onClick={() => setSelected("")}
              >
                <ChevronLeft size={16} />
                {label("back")}
              </button>
              <Detail
                key={active.id + active.revision}
                item={active}
                items={items}
                busy={busy}
                change={(u) => void change(active, u)}
                select={(id) => {
                  setQuery("");
                  setFilter("all");
                  setSelected(id);
                }}
              />
            </>
          )}
        </article>
      </div>
    </AppModal>
  );
}
function Detail({
  item,
  items,
  busy,
  change,
  select,
}: {
  item: MemoryFact;
  items: MemoryFact[];
  busy: boolean;
  change: (update: Change) => void;
  select: (id: string) => void;
}) {
  const { t } = useTranslation();
  const label = (key: string) => t("memoryCenter." + key);
  const [edit, setEdit] = useState(false);
  const [forget, setForget] = useState(false);
  const [draft, setDraft] = useState({
    fact: item.fact,
    importance: item.importance,
    pinned: item.pinned,
    expires: item.expires,
  });
  const source = (s: MemoryFact["source"]) =>
    s ? (
      <Link to={"/chat/" + encodeURIComponent(s.id)}>{s.name}</Link>
    ) : (
      label("unavailable")
    );
  const related = items.filter((f) => item.related.includes(f.id));
  return (
    <>
      <h3>{item.key}</h3>
      <small>
        {item.channel ? label("channel") : "Console"} · {item.date} ·{" "}
        {label(item.status)}
      </small>
      {edit ? (
        <div className={styles.edit}>
          <Input.TextArea
            aria-label={label("fact")}
            value={draft.fact}
            maxLength={800}
            autoSize={{ minRows: 3, maxRows: 8 }}
            onChange={(e) => setDraft({ ...draft, fact: e.target.value })}
          />
          <label>
            {label("importance")}
            <Select
              value={draft.importance}
              options={[1, 2, 3, 4, 5].map((value) => ({
                value,
                label: String(value),
              }))}
              onChange={(importance) => setDraft({ ...draft, importance })}
            />
          </label>
          <label>
            {label("pinned")}
            <Switch
              checked={draft.pinned}
              onChange={(pinned) => setDraft({ ...draft, pinned })}
            />
          </label>
          <label>
            {label("expiry")}
            <input
              type="date"
              value={draft.expires}
              disabled={draft.pinned}
              onChange={(e) => setDraft({ ...draft, expires: e.target.value })}
            />
          </label>
          <small>{label("rules")}</small>
          <div className={styles.actions}>
            <Button
              type="primary"
              disabled={busy || !draft.fact.trim()}
              onClick={() => change({ action: "edit", ...draft })}
            >
              {label("save")}
            </Button>
            <Button onClick={() => setEdit(false)}>{label("cancel")}</Button>
          </div>
        </div>
      ) : (
        <>
          <p className={styles.fact}>{item.fact}</p>
          <small>
            {label("importance")} {item.importance}/5 · {label("confirmed")}{" "}
            {item.confirmations}
            {item.expires &&
              !item.pinned &&
              " · " + label("expiry") + " " + item.expires}
          </small>
          <p>
            {label("source")} ·{" "}
            {item.manual && !item.source
              ? label("manual")
              : source(item.source)}
          </p>
          {item.pending && (
            <section className={styles.conflict}>
              <strong>{label("pending")}</strong>
              <p>{item.pending}</p>
              {source(item.pendingSource)}
              <div className={styles.actions}>
                <Button
                  disabled={busy}
                  onClick={() => change({ action: "accept" })}
                >
                  {label("accept")}
                </Button>
                <Button
                  disabled={busy}
                  onClick={() => change({ action: "keep" })}
                >
                  {label("keep")}
                </Button>
              </div>
            </section>
          )}
          {forget ? (
            <section role="alert">
              <p>{label("warning")}</p>
              <div className={styles.actions}>
                <Button
                  danger
                  disabled={busy}
                  onClick={() => change({ action: "forget" })}
                >
                  {label("confirmForget")}
                </Button>
                <Button onClick={() => setForget(false)}>
                  {label("cancel")}
                </Button>
              </div>
            </section>
          ) : (
            <div className={styles.actions}>
              <Button disabled={busy} onClick={() => setEdit(true)}>
                {label("edit")}
              </Button>
              <Button
                danger
                type="text"
                disabled={busy}
                onClick={() => setForget(true)}
              >
                {label("forget")}
              </Button>
            </div>
          )}
        </>
      )}
      {related.length > 0 && (
        <section>
          <strong>{label("related")}</strong>
          {related.map((f) => (
            <button
              className={styles.related}
              type="button"
              key={f.id}
              onClick={() => select(f.id)}
            >
              {f.key} · {f.fact}
            </button>
          ))}
        </section>
      )}
      <section>
        <strong>{label("recent")}</strong>
        {item.recalls.length === 0 ? (
          <p>{label("unused")}</p>
        ) : (
          item.recalls.map((r, i) => (
            <p key={i}>
              <small>
                {new Date(r.at).toLocaleString()} · {source(r.source)}
              </small>
              <br />
              {r.reason.split("+").map(label).join(" · ")} ·{" "}
              {r.score.toFixed(3)}
            </p>
          ))
        )}
      </section>
    </>
  );
}

function size(bytes: number) {
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1048576) return (bytes / 1024).toFixed(1) + " KiB";
  return (bytes / 1048576).toFixed(1) + " MiB";
}
function StoragePanel({ agent, close }: { agent: string; close: () => void }) {
  const { t } = useTranslation();
  const label = (key: string) => t("memoryCenter." + key);
  const [stats, setStats] = useState<StorageStats>();
  const [draft, setDraft] = useState<Retention>();
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState(false);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    const ctrl = new AbortController();
    void memoryStorage(agent, undefined, ctrl.signal)
      .then((result) => {
        if (!ctrl.signal.aborted) {
          setStats(result);
          setDraft(result.policy);
        }
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setError(true);
      });
    return () => ctrl.abort();
  }, [agent, reload]);
  const dirty = JSON.stringify(draft) !== JSON.stringify(stats?.policy);
  async function submit(action: "clean" | "save") {
    if (!stats || !draft) return;
    setBusy(true);
    setMessage("");
    try {
      const result = await memoryStorage(
        agent,
        action === "clean"
          ? { action, token: stats.token }
          : { action, ...draft },
      );
      setStats(result);
      setDraft(result.policy);
      setMessage(
        action === "clean"
          ? t("memoryCenter.cleaned", { count: result.removed })
          : label("saved"),
      );
    } catch {
      setError(true);
    } finally {
      setBusy(false);
      setConfirm(false);
    }
  }
  return (
    <AppModal
      open
      title={label("storage")}
      footer={null}
      onCancel={close}
      width={500}
    >
      {error ? (
        <div role="alert">
          {label(stats ? "saveError" : "loadError")}{" "}
          <Button
            onClick={() => {
              setError(false);
              setStats(undefined);
              setReload((n) => n + 1);
            }}
          >
            {label("refresh")}
          </Button>
        </div>
      ) : !stats || !draft ? (
        <Spin />
      ) : (
        <div className={styles.storage}>
          <strong>
            {t("memoryCenter.usage", {
              total: stats.total,
              expired: stats.expired,
              size: size(stats.bytes),
            })}
          </strong>
          {stats.warning && (
            <div role="alert" className={styles.error}>
              {label("warn")}
            </div>
          )}
          {stats.reviewed && (
            <small>
              {t("memoryCenter.lastReview", {
                date: stats.reviewed,
                count: stats.review,
              })}
            </small>
          )}
          <label>
            {label("enabled")}
            <Switch
              checked={draft.enabled}
              disabled={busy || confirm}
              onChange={(enabled) => {
                setDraft({ ...draft, enabled });
                setMessage("");
              }}
            />
          </label>
          {(
            [
              "graceDays",
              "journalDays",
              "digestDays",
              "reviewDays",
              "warningMiB",
            ] as const
          ).map((key) => (
            <label key={key}>
              {label(key)}
              <input
                type="number"
                min={1}
                max={key === "warningMiB" ? 1048576 : 36500}
                disabled={busy || confirm}
                value={draft[key] || ""}
                onChange={(e) => {
                  setDraft({ ...draft, [key]: Number(e.target.value) });
                  setMessage("");
                }}
              />
            </label>
          ))}
          <small>{label("protection")}</small>
          {dirty ? (
            <Button
              type="primary"
              disabled={
                busy ||
                Object.entries(draft).some(
                  ([k, v]) =>
                    typeof v === "number" &&
                    (!Number.isInteger(v) ||
                      v < 1 ||
                      v > (k === "warningMiB" ? 1048576 : 36500)),
                )
              }
              onClick={() => submit("save")}
            >
              {label("save")}
            </Button>
          ) : (
            <>
              <strong>
                {t("memoryCenter.preview", {
                  count: stats.count,
                  size: size(stats.reclaim),
                })}
              </strong>
              {confirm ? (
                <div className={styles.actions}>
                  <Button
                    danger
                    disabled={busy}
                    onClick={() => submit("clean")}
                  >
                    {label("confirmClean")}
                  </Button>
                  <Button disabled={busy} onClick={() => setConfirm(false)}>
                    {label("cancel")}
                  </Button>
                </div>
              ) : (
                <Button
                  disabled={busy || !stats.count}
                  onClick={() => setConfirm(true)}
                >
                  {label("clean")}
                </Button>
              )}
            </>
          )}
          {message && <span role="status">{message}</span>}
        </div>
      )}
    </AppModal>
  );
}

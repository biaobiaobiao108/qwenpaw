import { useEffect, useState } from "react";
import { Button, Modal, Input, Switch } from "@agentscope-ai/design";
import { Select, Spin } from "antd";
import { BookOpen, ChevronLeft, Pin, Search } from "lucide-react";
import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import {
  memoryFacts,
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
] as const;
function matches(f: MemoryFact, filter: string) {
  if (filter === "pending") return !!f.pending;
  if (filter === "related") return !!f.related.length;
  return filter === "all" || filter === f.status;
}

function MemoryCenter({ agent, close }: { agent: string; close: () => void }) {
  const { t } = useTranslation();
  const label = (key: string) => t("memoryCenter." + key);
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
    <Modal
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
      <div className={styles.grid} data-detail={Boolean(selected && active)}>
        <aside>
          <div className={styles.search}>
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
    </Modal>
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

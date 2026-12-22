// Port of app/notification_store.py: bounded, non-consuming events
// for desktop notification polling.
export interface NotificationEvent {
  id: string;
  category: string;
  agent_id: string;
  title: string;
  body: string;
  created_at: number;
  session_id: string | null;
  inbox_event_id: string | null;
}

const MAX_EVENTS = 500;
const MAX_AGE_SECONDS = 300;
const PUBLISH_CATEGORIES = new Set(["cron", "heartbeat", "mail"]);
const SUPPRESSED_HEARTBEAT_BODIES = new Set([
  "",
  "HEARTBEAT_OK",
  "Heartbeat task finished successfully.",
]);

export class NotificationStore {
  private events: NotificationEvent[] = [];
  private readonly now: () => number;

  constructor(now: () => number = () => Date.now() / 1000) {
    this.now = now;
  }

  publish(args: {
    category: string;
    agentId: string;
    title: string;
    body: string;
    eventId?: string | null;
    sessionId?: string | null;
  }): void {
    this.events.push({
      id: args.eventId ?? crypto.randomUUID(),
      category: args.category,
      agent_id: args.agentId,
      title: args.title,
      body: args.body.slice(0, 500),
      created_at: this.now(),
      session_id: args.sessionId ?? null,
      inbox_event_id: args.eventId ?? null,
    });
    if (this.events.length > MAX_EVENTS)
      this.events.splice(0, this.events.length - MAX_EVENTS);
  }

  publishInbox(event: {
    source_type: string;
    status: string;
    body: string;
    agent_id: string;
    title: string;
    id: string;
  }): void {
    const category = event.source_type;
    if (!PUBLISH_CATEGORIES.has(category)) return;
    const body = event.body.trim();
    if (
      category === "heartbeat" &&
      event.status === "success" &&
      SUPPRESSED_HEARTBEAT_BODIES.has(body)
    )
      return;
    this.publish({
      category,
      agentId: event.agent_id,
      title: event.title,
      body,
      eventId: event.id,
    });
  }

  snapshot(): NotificationEvent[] {
    const cutoff = this.now() - MAX_AGE_SECONDS;
    while (
      this.events.length > 0 &&
      (this.events[0] as NotificationEvent).created_at < cutoff
    )
      this.events.shift();
    return [...this.events];
  }
}

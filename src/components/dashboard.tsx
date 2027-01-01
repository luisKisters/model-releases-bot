"use client";

import { useEffect, useState } from "react";
import { useConvexConnectionState, useQuery } from "convex/react";
import { api } from "../../convex/_generated/api";

type DashboardProps = {
  convexConfigured: boolean;
};

export function Dashboard({ convexConfigured }: DashboardProps) {
  if (!convexConfigured) {
    return (
      <main className="page">
        <div className="shell setup">
          <div className="eyebrow">Setup needed</div>
          <h1>Model Release Radar</h1>
          <p className="subhead">
            Add <code>NEXT_PUBLIC_CONVEX_URL</code> to <code>.env.local</code>, run{" "}
            <code>npm run convex:dev</code>, then refresh this page.
          </p>
        </div>
      </main>
    );
  }

  return <DashboardLogin />;
}

const PASSWORD_KEY = "radar-dashboard-password";

function DashboardLogin() {
  // Null until the browser storage was read, so that the form does not flash.
  const [password, setPassword] = useState<string | null>(null);
  const access = useQuery(api.dashboard.access, password === null ? "skip" : { password });

  useEffect(() => {
    let saved = "";
    try {
      saved = localStorage.getItem(PASSWORD_KEY) ?? "";
    } catch {
      // Without storage, the login lasts until the page is closed.
    }
    setPassword(saved);
  }, []);

  function changePassword(next: string) {
    try {
      if (next) localStorage.setItem(PASSWORD_KEY, next);
      else localStorage.removeItem(PASSWORD_KEY);
    } catch {
      // See above.
    }
    setPassword(next);
  }

  if (password !== null && access === "granted") {
    return <DashboardData password={password} onLogout={() => changePassword("")} />;
  }

  return (
    <main className="page">
      <div className="shell setup">
        <h1>Model Release Radar</h1>
        {access === "not_set_up" ? (
          <p className="subhead">
            The dashboard is locked, because it has no password yet. Set{" "}
            <code>DASHBOARD_PASSWORD</code> with at least 16 characters in the Convex environment
            variables. The Telegram alerts work without it.
          </p>
        ) : access === undefined ? (
          <div className="empty">Loading...</div>
        ) : (
          <form
            className="panel login"
            onSubmit={(event) => {
              event.preventDefault();
              changePassword(String(new FormData(event.currentTarget).get("password") ?? "").trim());
            }}
          >
            <label htmlFor="password">Password</label>
            <input id="password" name="password" type="password" autoComplete="current-password" required autoFocus />
            <button type="submit">Log in</button>
            {password ? (
              <p className="danger" role="alert">
                This password is wrong.
              </p>
            ) : null}
          </form>
        )}
      </div>
    </main>
  );
}

function DashboardData({ password, onLogout }: { password: string; onLogout: () => void }) {
  const overview = useQuery(api.dashboard.overview, { password });
  const sources = useQuery(api.dashboard.sources, { password });
  const { isWebSocketConnected, connectionRetries } = useConvexConnectionState();
  const offline = !isWebSocketConnected && connectionRetries > 0;

  if (!overview || !sources) {
    return (
      <main className="page">
        <div className="shell">
          <div className="empty">
            {offline ? "The server cannot be reached. Trying again..." : "Loading release radar..."}
          </div>
        </div>
      </main>
    );
  }

  return (
    <main className="page">
      <div className="shell">
        <header className="topbar">
          <div>
            <div className="eyebrow">Operator dashboard</div>
            <h1>Model Release Radar</h1>
            <p className="subhead">
              Monitors selected labs for official model release articles. Telegram alerts fire
              only for confirmed releases.
            </p>
          </div>
          <div className="topbar-side">
            {offline ? (
              <div className="pill danger">No connection, data may be old</div>
            ) : (
              <TelegramPill configured={overview.telegramConfigured} enabled={overview.telegramSendsEnabled} />
            )}
            <button className="pill" type="button" onClick={onLogout}>
              Log out
            </button>
          </div>
        </header>

        <section className="status-strip" aria-label="Radar status">
          <Stat label="Active sources" value={sources.activeSourceCount} />
          <Stat
            label="Failing sources"
            value={sources.failedSourceCount}
            tone={sources.failedSourceCount ? "danger" : "ok"}
          />
          <Stat label="Verified releases" value={overview.evalScoreSummary.verifiedNoteCount} tone="ok" />
          <Stat
            label="Last alert"
            value={overview.lastSentNotification ? formatTime(overview.lastSentNotification.createdAt) : "none yet"}
          />
        </section>

        <div className="grid">
          <div className="stack">
            <section className="panel">
              <h2>Checked Articles</h2>
              <ReleaseCandidateList candidates={overview.releaseCandidates} />
            </section>

            <section className="panel">
              <h2>Latest Articles Found</h2>
              <div className="signal-list">
                {overview.signals.length === 0 ? (
                  <div className="empty">No articles yet. The first poll runs within 5 minutes.</div>
                ) : (
                  overview.signals.slice(0, 15).map((signal) => (
                    <article className="signal" key={signal._id}>
                      <div className="signal-head">
                        <div>
                          <div className="signal-title">
                            {signal.url ? (
                              <a href={signal.url} target="_blank" rel="noreferrer">
                                {signal.title}
                              </a>
                            ) : (
                              signal.title
                            )}
                          </div>
                          <div className="meta">
                            <span>{signal.provider}</span>
                            <span>{signal.sourceLabel}</span>
                            <span>{formatTime(signal.firstSeenAt)}</span>
                          </div>
                        </div>
                        <div className="pill accent">{signal.confidence}</div>
                      </div>
                      {signal.modelNames.length > 0 ? (
                        <div className="meta">
                          {signal.modelNames.slice(0, 6).map((name) => (
                            <span className="pill" key={name}>
                              {name}
                            </span>
                          ))}
                        </div>
                      ) : null}
                    </article>
                  ))
                )}
              </div>
            </section>
          </div>

          <aside className="stack">
            <section className="panel">
              <h2>Verified Release Notes</h2>
              <VerifiedNoteList notes={overview.verifiedNotes} />
            </section>

            <section className="panel">
              <h2>Notifications</h2>
              <div className="notification-list">
                {overview.notifications.length === 0 ? (
                  <div className="empty">No Telegram sends yet.</div>
                ) : (
                  overview.notifications.map((notification) => (
                    <div className="row" key={notification._id}>
                      <div className="row-head">
                        <strong>{notification.channel}</strong>
                        <span className={notification.status === "sent" ? "pill ok" : "pill danger"}>
                          {notification.status}
                        </span>
                      </div>
                      <div className="meta">{formatTime(notification.createdAt)}</div>
                      {notification.error ? (
                        <div className="meta danger">{notification.error}</div>
                      ) : null}
                    </div>
                  ))
                )}
              </div>
            </section>

            <section className="panel">
              <h2>Latest Models</h2>
              <div className="model-list">
                {overview.models.length === 0 ? (
                  <div className="empty">No extracted model names yet.</div>
                ) : (
                  overview.models.map((model) => (
                    <div className="row" key={model._id}>
                      <div className="row-head">
                        <strong>{model.name}</strong>
                        <span className="pill">{model.provider}</span>
                      </div>
                      <div className="meta">Last seen {formatTime(model.lastSeenAt)}</div>
                    </div>
                  ))
                )}
              </div>
            </section>
          </aside>
        </div>

        <section className="panel section">
          <h2>Sources</h2>
          <SourcesTable sources={sources.sources} />
        </section>

        <SecretsPanel secrets={overview.secrets} missingSecrets={overview.missingSecrets} />
      </div>
    </main>
  );
}

function TelegramPill({ configured, enabled }: { configured: boolean; enabled: boolean }) {
  if (!configured) return <div className="pill warn">Telegram missing</div>;
  return (
    <div className={enabled ? "pill ok" : "pill warn"}>Telegram alerts {enabled ? "on" : "off"}</div>
  );
}

type SecretsShape = {
  telegram: boolean;
  deepseek: boolean;
  openrouter: boolean;
  artificialAnalysis: boolean;
};

function SecretsPanel({ secrets, missingSecrets }: { secrets: SecretsShape; missingSecrets: string[] }) {
  const labels: Record<keyof SecretsShape, string> = {
    telegram: "Telegram",
    deepseek: "DeepSeek",
    openrouter: "OpenRouter",
    artificialAnalysis: "Artificial Analysis",
  };

  return (
    <section className="panel section" aria-label="Secrets configuration">
      <h2>Secrets / Config</h2>
      <div className="secrets-grid">
        {(Object.keys(labels) as Array<keyof SecretsShape>).map((key) => (
          <div key={key} className="row">
            <span>{labels[key]}</span>
            <span className={secrets[key] ? "pill ok" : "pill warn"}>
              {secrets[key] ? "configured" : "missing"}
            </span>
          </div>
        ))}
      </div>
      {missingSecrets.length > 0 ? (
        <div className="meta warn">
          Missing: {missingSecrets.map((key) => labels[key as keyof SecretsShape]).join(", ")}. Add with{" "}
          <code>npx convex env set</code>.
        </div>
      ) : (
        <div className="meta ok">All secrets configured.</div>
      )}
    </section>
  );
}

type SourceRow = {
  _id: string;
  provider: string;
  label: string;
  url: string;
  enabled: boolean;
  failureCount: number;
  lastError?: string;
  lastPolledAt?: number;
};

function SourcesTable({ sources }: { sources: SourceRow[] }) {
  if (sources.length === 0) {
    return <div className="empty">No sources synced yet.</div>;
  }

  return (
    <div className="source-list">
      {sources.map((source) => (
        <div className={`row ${!source.enabled ? "row-disabled" : ""}`} key={source._id}>
          <div className="row-head">
            <strong>{source.label}</strong>
            <span className="pill">{source.provider}</span>
            {source.enabled ? null : <span className="pill warn">disabled</span>}
            {source.failureCount > 0 ? (
              <span className="pill danger">failures: {source.failureCount}</span>
            ) : null}
          </div>
          <div className="meta">
            <a href={source.url} target="_blank" rel="noreferrer">
              {source.url}
            </a>
            {source.lastPolledAt ? <span>Polled {formatTime(source.lastPolledAt)}</span> : null}
            {source.lastError ? (
              <span className={source.enabled ? "danger" : "warn"}>{source.lastError}</span>
            ) : null}
          </div>
        </div>
      ))}
    </div>
  );
}

type ReleaseCandidateRow = {
  _id: string;
  lab: string;
  title: string;
  canonicalArticleUrl: string;
  status: string;
  modelNames: string[];
  releaseDate?: string;
  discoveredAt: number;
  gateResult: { shouldSend: boolean; reasons: string[] };
  deliveryStatus?: string;
  deliveryError?: string;
  totalCostUsd: number;
  evidenceDocUrls: string[];
};

function ReleaseCandidateList({ candidates }: { candidates: ReleaseCandidateRow[] }) {
  if (candidates.length === 0) {
    return <div className="empty">No article has been checked yet. Posts from the first poll are only remembered, so old releases are not sent.</div>;
  }

  return (
    <div className="signal-list">
      {candidates.map((candidate) => (
        <article className="signal" key={candidate._id}>
          <div className="signal-head">
            <div>
              <div className="signal-title">
                <a href={candidate.canonicalArticleUrl} target="_blank" rel="noreferrer">
                  {candidate.title}
                </a>
              </div>
              <div className="meta">
                <span>{candidate.lab}</span>
                {candidate.releaseDate ? <span>{candidate.releaseDate.slice(0, 10)}</span> : null}
                <span>{formatTime(candidate.discoveredAt)}</span>
              </div>
            </div>
            <CandidateStatusPill candidate={candidate} />
          </div>
          {candidate.modelNames.length > 0 ? (
            <div className="meta">
              {candidate.modelNames.slice(0, 6).map((name) => (
                <span className="pill" key={name}>
                  {name}
                </span>
              ))}
            </div>
          ) : null}
          <div className="meta">
            {candidate.totalCostUsd > 0 ? <span>Cost: ${candidate.totalCostUsd.toFixed(4)}</span> : null}
            {candidate.evidenceDocUrls.length > 0 ? (
              <span>Evidence: {candidate.evidenceDocUrls.length} doc(s)</span>
            ) : null}
          </div>
          {!candidate.gateResult.shouldSend ? (
            <div className="meta">
              {candidate.gateResult.reasons.join("; ").replace("awaiting_classification", "Waiting for the check")}
            </div>
          ) : null}
          {candidate.gateResult.shouldSend && candidate.deliveryStatus !== "sent" && candidate.deliveryError ? (
            <div className="meta danger">{candidate.deliveryError}</div>
          ) : null}
        </article>
      ))}
    </div>
  );
}

function CandidateStatusPill({ candidate }: { candidate: ReleaseCandidateRow }) {
  const { status, deliveryStatus, gateResult } = candidate;
  if (deliveryStatus === "sent") return <div className="pill ok">sent</div>;
  if (deliveryStatus === "duplicate") return <div className="pill">already sent</div>;
  if (status === "failed") return <div className="pill danger">check failed</div>;
  if (gateResult.shouldSend) {
    return status === "rejected"
      ? <div className="pill danger">not sent</div>
      : <div className="pill accent">release, not sent yet</div>;
  }
  return <div className="pill">{status === "rejected" ? "not a release" : "waiting"}</div>;
}

type VerifiedNoteRow = {
  _id: string;
  lab: string;
  title: string;
  canonicalArticleUrl: string;
  modelNames: string[];
  releaseDate?: string;
  verifierStatus: string;
  checkedClaims: number;
  unsupportedCount: number;
  totalCostUsd: number;
  notified: boolean;
  sentAt?: number;
  createdAt: number;
  findings: Array<{ claim: string; issue: string; severity: string }>;
};

function VerifiedNoteList({ notes }: { notes: VerifiedNoteRow[] }) {
  if (notes.length === 0) {
    return <div className="empty">No verified release notes yet.</div>;
  }

  return (
    <div className="signal-list">
      {notes.map((note) => (
        <article className="signal" key={note._id}>
          <div className="signal-head">
            <div>
              <div className="signal-title">
                <a href={note.canonicalArticleUrl} target="_blank" rel="noreferrer">
                  {note.title}
                </a>
              </div>
              <div className="meta">
                <span>{note.lab}</span>
                {note.releaseDate ? <span>Released {note.releaseDate.slice(0, 10)}</span> : null}
                <span>{formatTime(note.createdAt)}</span>
              </div>
            </div>
            <div className={`pill ${note.verifierStatus === "verified" ? "ok" : "danger"}`}>
              {note.verifierStatus}
            </div>
          </div>
          <div className="meta">
            <span>Claims checked: {note.checkedClaims}</span>
            {note.unsupportedCount > 0 ? (
              <span className="warn">Unsupported: {note.unsupportedCount}</span>
            ) : null}
            <span>Cost: ${note.totalCostUsd.toFixed(4)}</span>
            {note.notified ? (
              <span className="pill ok">sent{note.sentAt ? ` ${formatTime(note.sentAt)}` : ""}</span>
            ) : (
              <span className="pill warn">not sent</span>
            )}
          </div>
          {note.modelNames.length > 0 ? (
            <div className="meta">
              {note.modelNames.slice(0, 6).map((name) => (
                <span className="pill" key={name}>
                  {name}
                </span>
              ))}
            </div>
          ) : null}
          {note.findings.filter((f) => f.severity === "block").length > 0 ? (
            <div className="meta danger">
              Blocking findings:{" "}
              {note.findings
                .filter((f) => f.severity === "block")
                .map((f) => f.issue)
                .join(", ")}
            </div>
          ) : null}
        </article>
      ))}
    </div>
  );
}

function Stat({
  label,
  value,
  tone,
}: {
  label: string;
  value: number | string;
  tone?: "ok" | "danger" | "warn";
}) {
  return (
    <div className="stat">
      <span>{label}</span>
      <strong className={tone === "danger" ? "danger" : tone === "warn" ? "warn" : undefined}>
        {value}
      </strong>
    </div>
  );
}

function formatTime(value: number) {
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(value);
}

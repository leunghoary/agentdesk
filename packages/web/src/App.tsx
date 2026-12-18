import { useCallback, useEffect, useState } from "react";
import {
  createTask,
  createWorkflow,
  fetchStats,
  fetchTasks,
  reviewTask,
  runWorkflow,
  startTask,
  type Stats,
  type Task
} from "./api";

const COLUMNS: Array<{ key: Task["status"][]; title: string }> = [
  { key: ["queued"], title: "Queued" },
  { key: ["running"], title: "Running" },
  { key: ["waiting_review"], title: "Waiting review" },
  { key: ["done", "failed"], title: "Done / Failed" }
];

const SAMPLE_WORKFLOW = `name: test-suite
steps:
  - name: run tests
    run: echo "tests ok"
  - name: build
    run: echo "build ok"
`;

export default function App() {
  const [tasks, setTasks] = useState<Task[]>([]);
  const [stats, setStats] = useState<Stats | null>(null);
  const [title, setTitle] = useState("");
  const [adapter, setAdapter] = useState("mock");
  const [selected, setSelected] = useState<Task | null>(null);
  const [yaml, setYaml] = useState(SAMPLE_WORKFLOW);
  const [workflowId, setWorkflowId] = useState<string | null>(null);
  const [workflowResult, setWorkflowResult] = useState<string>("");
  const [error, setError] = useState<string>("");
  const [tokenInput, setTokenInput] = useState("");

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const urlToken = params.get("token");
    if (!urlToken) return;
    localStorage.setItem("agentdesk_token", urlToken);
    params.delete("token");
    const query = params.toString();
    window.history.replaceState({}, "", `${window.location.pathname}${query ? `?${query}` : ""}`);
  }, []);

  const refresh = useCallback(async () => {
    try {
      const [taskRes, statsRes] = await Promise.all([fetchTasks(), fetchStats()]);
      setTasks(taskRes.tasks);
      setStats(statsRes);
      setError("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), 2000);
    return () => clearInterval(timer);
  }, [refresh]);

  const submitTask = async () => {
    if (!title.trim()) return;
    await createTask(title.trim(), adapter);
    setTitle("");
    await refresh();
  };

  const act = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <div className="app">
      <header>
        <div>
          <h1>AgentDesk</h1>
          <p className="subtitle">Multi-agent task board, handoffs, review queue and cost tracking</p>
        </div>
        <div className="stats">
          <div className="stat">
            <span>Tasks</span>
            <strong>{tasks.length}</strong>
          </div>
          <div className="stat">
            <span>Pending reviews</span>
            <strong>{stats?.pendingReviews ?? 0}</strong>
          </div>
          <div className="stat">
            <span>Est. cost</span>
            <strong>${(stats?.costUsd ?? 0).toFixed(4)}</strong>
          </div>
          <div className="stat">
            <span>This month</span>
            <strong>${(stats?.monthlySpendUsd ?? 0).toFixed(4)}</strong>
          </div>
        </div>
      </header>

      {error && (
        <div className="error">
          {error}
          {error.includes("unauthorized") && (
            <>
              {" "}
              <input
                value={tokenInput}
                onChange={(event) => setTokenInput(event.target.value)}
                placeholder="Paste member token"
              />
              <button
                onClick={() => {
                  localStorage.setItem("agentdesk_token", tokenInput.trim());
                  window.location.reload();
                }}
              >
                Save token
              </button>
            </>
          )}
        </div>
      )}

      <section className="new-task">
        <input
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          placeholder="New task title, e.g. Fix flaky checkout test"
          onKeyDown={(event) => {
            if (event.key === "Enter") void submitTask();
          }}
        />
        <select value={adapter} onChange={(event) => setAdapter(event.target.value)}>
          <option value="mock">mock</option>
          <option value="claude">claude</option>
          <option value="codex">codex</option>
        </select>
        <button onClick={() => void submitTask()}>Add task</button>
      </section>

      <main className="board">
        {COLUMNS.map((column) => (
          <div className="column" key={column.title}>
            <h2>
              {column.title}{" "}
              <span>{tasks.filter((task) => column.key.includes(task.status)).length}</span>
            </h2>
            {tasks
              .filter((task) => column.key.includes(task.status))
              .map((task) => (
                <article
                  className="card"
                  key={task.id}
                  onClick={() => setSelected(task)}
                  data-status={task.status}
                >
                  <h3>{task.title}</h3>
                  <div className="meta">
                    <span>{task.adapter}</span>
                    <span>{task.status}</span>
                    <span>${(task.costUsd ?? 0).toFixed(4)}</span>
                  </div>
                  <div className="actions" onClick={(event) => event.stopPropagation()}>
                    {task.status === "queued" && (
                      <button onClick={() => void act(() => startTask(task.id))}>Start</button>
                    )}
                    {task.status === "failed" && (
                      <button onClick={() => void act(() => startTask(task.id))}>Retry</button>
                    )}
                    {task.status === "waiting_review" && (
                      <>
                        <button onClick={() => void act(() => reviewTask(task.id, "approve"))}>
                          Approve
                        </button>
                        <button
                          className="danger"
                          onClick={() => {
                            const comment = window.prompt(
                              "打回原因 / 补充信息（会带给 AI 重跑）",
                              ""
                            );
                            if (comment === null) return;
                            void act(() =>
                              reviewTask(task.id, "reject", comment.trim() || "changes requested")
                            );
                          }}
                        >
                          Reject & rerun
                        </button>
                      </>
                    )}
                  </div>
                </article>
              ))}
          </div>
        ))}
      </main>

      <section className="panels">
        <div className="panel">
          <h2>Handoff</h2>
          {selected?.handoff ? (
            <div className="handoff">
              <p>
                <strong>Goal:</strong> {selected.handoff.goal}
              </p>
              <h4>Done</h4>
              <ul>
                {selected.handoff.done.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
              <h4>Open</h4>
              <ul>
                {selected.handoff.open.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
              <h4>Next</h4>
              <ul>
                {selected.handoff.next.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </div>
          ) : (
            <p className="muted">Select a reviewed task to see its handoff summary.</p>
          )}
        </div>

        <div className="panel">
          <h2>YAML workflow</h2>
          <textarea value={yaml} onChange={(event) => setYaml(event.target.value)} rows={10} />
          <div className="actions">
            <button
              onClick={() =>
                void act(async () => {
                  const workflow = await createWorkflow(yaml);
                  setWorkflowId(workflow.id);
                  setWorkflowResult(`created workflow ${workflow.name}`);
                })
              }
            >
              Save workflow
            </button>
            <button
              disabled={!workflowId}
              onClick={() =>
                void act(async () => {
                  if (!workflowId) return;
                  const result = await runWorkflow(workflowId);
                  setWorkflowResult(
                    `${result.run.status}: ` +
                      result.run.steps.map((step) => `${step.name}=${step.status}`).join(", ")
                  );
                })
              }
            >
              Run last saved
            </button>
          </div>
          {workflowResult && <pre className="muted">{workflowResult}</pre>}
        </div>
      </section>
    </div>
  );
}

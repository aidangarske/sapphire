import { useBindings as useInput, MouseProvider, useMouseNavigation, usePointer } from "./mouse.tsx";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Box, Text, useApp, useStdout } from "ink";
import { ThemeProvider } from "./useTheme.tsx";
import { getTheme, THEMES } from "./theme.ts";
import { TabBar, TABS, type View } from "./components/TabBar.tsx";
import { StatusBar, toolbarHeight } from "./components/StatusBar.tsx";
import { HelpOverlay } from "./components/HelpOverlay.tsx";
import { CommandPalette, type Command } from "./components/CommandPalette.tsx";
import { NotesScreen } from "./screens/NotesScreen.tsx";
import type { PrConversation } from "../services/prSessions.ts";
import { PrSessionsScreen } from "./screens/PrSessionsScreen.tsx";
import { TopScreen } from "./screens/TopScreen.tsx";
import { WatcherScreen } from "./screens/WatcherScreen.tsx";
import { PrScreen, type PrCategory } from "./screens/PrScreen.tsx";
import { loadConfig, updateConfig } from "../platform/config.ts";
import { runDailyCycle } from "../services/dailyCycle.ts";
import { flushDailyToNote, importStagedDailyLogs } from "../services/daily.ts";
import { usePrPanel } from "./usePrPanel.ts";
import { prKey } from "../core/github/types.ts";
import { usePoll } from "./usePoll.ts";
import { watcherAvailable, watcherState } from "../services/top.ts";
import { inputLocked } from "./inputLock.ts";

export function App(props: { ws: string; suspendAndEdit: (path: string) => Promise<void> }) {
  return <MouseProvider><Workspace {...props} /></MouseProvider>;
}

function Workspace({
  ws,
  suspendAndEdit,
}: {
  ws: string;
  suspendAndEdit: (path: string) => Promise<void>;
}) {
  const { exit } = useApp();
  const { stdout } = useStdout();
  type Route = {view: View; topSession: string; prFocus: string; picker?: boolean; origin?: PrConversation};
  const initial: Route = {view:TABS[0].id, topSession:"", prFocus:""};
  const [prCategory, setPrCategory] = useState<PrCategory>("all");
  const [collapsedRepos, setCollapsedRepos] = useState<Set<string>>(() => new Set());
  const collapseRepo = useCallback((repo: string, collapsed: boolean) => {
    setCollapsedRepos(previous => {
      const key = repo.toLowerCase();
      if (previous.has(key) === collapsed) return previous;
      const next = new Set(previous);
      if (collapsed) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);
  const [route, setRoute] = useState<Route>(initial);
  const {view, topSession, prFocus} = route;
  const history = useRef({entries:[initial], index:0});
  const mouse = usePointer();
  const go = (next: Route) => {
    const h = history.current, old = h.entries[h.index];
    if (old.view === next.view && old.topSession === next.topSession && old.prFocus === next.prFocus && old.picker === next.picker && old.origin === next.origin) return;
    h.entries.splice(h.index + 1, Infinity, next);
    h.index++; setRoute(next);
  };
  const travel = (delta: number) => {
    const h = history.current, index = h.index + delta;
    if (index >= 0 && index < h.entries.length) { h.index = index; setRoute(h.entries[index]); }
  };
  const panel = usePrPanel(view === "prs" || view === "top");
  const selectSession = (key: string, match: PrConversation) =>
    go({view:"top", prFocus:key, topSession:match.session.id, origin:match});
  const openPrSessions = (key: string) => {
    const matches = panel.conversations.get(key.toLowerCase()) || [];
    if (!matches.length) return;
    const h = history.current;
    h.entries[h.index] = {...route, prFocus:key};
    if (matches.length === 1) selectSession(key, matches[0]);
    else go({view:"top", prFocus:key, topSession:"", picker:true});
  };
  const watchState = usePoll(watcherState, view === "top" && !!topSession && watcherAvailable(), 10_000, 0);
  const watched = useMemo(() => new Set(watchState.value?.prs.map((p) => p.pr.toLowerCase())), [watchState.value]);
  const navigate = (v: View) => {
    mouse?.navigate("leave");
    setPalette(false); setHelp(false); go({...initial, view:v});
  };
  const [themeId, setThemeId] = useState(() => loadConfig().theme);
  const [help, setHelp] = useState(false);
  const [palette, setPalette] = useState(false);
  const [hints, setHints] = useState<string>(initial.view);
  const [toastMsg, setToastMsg] = useState<string>();
  const [notesRevision, setNotesRevision] = useState(0);
  const [rows, setRows] = useState(stdout.rows || 30);
  const [cols, setCols] = useState(stdout.columns || 100);

  useEffect(() => {
    const onResize = () => {
      setRows(stdout.rows || 30);
      setCols(stdout.columns || 100);
    };
    if (typeof (stdout as any).on !== "function") return;
    stdout.on("resize", onResize);
    return () => {
      stdout.off("resize", onResize);
    };
  }, [stdout]);

  const toastTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const toast = useCallback((t: string) => {
    setToastMsg(t);
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToastMsg(undefined), 2000);
  }, []);
  useEffect(() => () => clearTimeout(toastTimer.current), []);

  // Background poll while the TUI is open: today's wolfSSL GitHub activity and
  // any pending midnight rollover/Daily Notes update.
  useEffect(() => {
    let stop = false;
    const tick = async () => {
      if (stop) return;
      const result = await runDailyCycle(ws).catch(() => null);
      if (!result || stop) return;
      if (result.flushed.length) setNotesRevision((n) => n + 1);
    };
    const first = setTimeout(() => void tick(), 3000);
    const id = setInterval(() => void tick(), 60000);
    return () => {
      stop = true;
      clearTimeout(first);
      clearInterval(id);
    };
  }, [ws]);

  const cycleTheme = () => {
    const i = THEMES.findIndex((x) => x.id === themeId);
    const next = THEMES[(i + 1) % THEMES.length].id;
    setThemeId(next);
    updateConfig({ theme: next });
    toast(`theme: ${next}`);
  };

  const updateDailyNotes = () => {
    try {
      const result = importStagedDailyLogs(ws);
      if (result.changed) {
        navigate("notes");
        setNotesRevision((n) => n + 1);
        toast(`daily notes updated: ${result.dates.join(", ")}`);
      } else if (result.scanned) {
        toast("daily notes already up to date");
      } else {
        toast("no staged daily log found");
      }
    } catch {
      toast("daily notes update failed");
    }
  };

  const commands: Command[] = useMemo(
    () => [
      ...TABS.map(({id, command}) => ({ id, label: command, run: () => navigate(id) })),
      { id: "theme", label: "Cycle theme", run: cycleTheme },
      { id: "daily-log-import", label: "Update Daily Notes from nightly log", run: updateDailyNotes },
      {
        id: "log",
        label: "Log today → daily note",
        run: () => toast(flushDailyToNote(ws) ? "logged today" : "nothing to log"),
      },
      { id: "help", label: "Show keybindings", run: () => setHelp(true) },
      { id: "quit", label: "Quit Sapphire", run: () => exit() },
      ...THEMES.map((t) => ({
        id: `theme-${t.id}`,
        label: `Theme: ${t.name}`,
        run: () => {
          setThemeId(t.id);
          updateConfig({ theme: t.id });
          toast(`theme: ${t.id}`);
        },
      })),
    ],
    [ws, themeId],
  );

  const overlay = help || palette;
  useMouseNavigation({back: () => travel(-1)}, 0);
  useMouseNavigation({forward: () => travel(1)}, 3, history.current.index < history.current.entries.length - 1 && !overlay);
  useMouseNavigation({back: () => { setHelp(false); setPalette(false); }, forward: () => {}}, 8, overlay);
  useInput((input, key) => {
    if (inputLocked()) return; // a text box / confirm / palette owns input
    if (help) {
      if (input === "?" || key.escape) setHelp(false);
      return;
    }
    const tab = TABS.find((t) => t.key === input);
    if (input === ":") setPalette(true);
    else if (input === "?") setHelp(true);
    else if (tab) navigate(tab.id);
    else if (input === "u") updateDailyNotes();
    else if (key.tab) {
      const index = TABS.findIndex((t) => t.id === view);
      navigate(TABS[(index + (key.shift ? -1 : 1) + TABS.length) % TABS.length].id);
    } else if (input === "t") cycleTheme();
    else if (input === "q" || (key.ctrl && input === "c")) exit();
  });

  const toolbar = palette ? "palette" : help ? "help" : hints;
  const contentHeight = Math.max(4, rows - 2 - toolbarHeight(toolbar, cols));
  const theme = getTheme(themeId);

  return (
    <ThemeProvider id={themeId}>
      <Box flexDirection="column" width={cols} height={rows}>
        <TabBar view={view} workspace={ws} themeName={theme.name} width={cols} onView={navigate}
          onCommands={() => { mouse?.navigate("leave"); setHelp(false); setPalette(!palette); }}
          onHelp={() => { mouse?.navigate("leave"); setPalette(false); setHelp(!help); }} onTheme={cycleTheme} />
        <Box flexGrow={1} paddingX={1}>
          {palette ? (
            <CommandPalette height={contentHeight} commands={commands} onClose={() => setPalette(false)} />
          ) : help ? (
            <HelpOverlay height={contentHeight} width={cols - 2} onClose={() => setHelp(false)} />
          ) : view === "notes" ? (
            <NotesScreen revision={notesRevision} ws={ws} active={!overlay} height={contentHeight} width={cols - 2} suspendAndEdit={suspendAndEdit} setHints={setHints} toast={toast} />
          ) : view === "watcher" ? (
            <WatcherScreen active={!overlay} width={cols - 2} height={contentHeight} prs={panel.prs} initialKey={prFocus}
              setHints={setHints} onBack={() => go({...route, view:"prs"})} />
          ) : view === "top" && route.picker ? (
            <PrSessionsScreen pr={prFocus} matches={panel.conversations.get(prFocus.toLowerCase()) || []}
              height={contentHeight} onBack={() => travel(-1)} onPick={m => selectSession(prFocus, m)} setHints={setHints}/>
          ) : view === "top" ? (
            <TopScreen panel={panel} sessionId={topSession} initialPr={prFocus} watched={watched}
              origin={route.origin} toast={toast} onSession={(id) => !id && route.origin ? travel(-1) : go({view:"top", prFocus:"", topSession:id})}
              onPr={(p) => go({topSession, prFocus:prKey(p), view:"prs"})} active={!overlay} width={cols - 2} height={contentHeight} setHints={setHints} />
          ) : (
            <PrScreen category={prCategory} onCategoryChange={setPrCategory}
              collapsedRepos={collapsedRepos} onCollapseRepo={collapseRepo} panel={panel} onSessions={openPrSessions} onWatcher={(key) => go({...route, view:"watcher", prFocus:key})} width={cols - 2} initialKey={prFocus}
              onBack={prFocus && topSession ? () => travel(-1) : undefined} active={!overlay} height={contentHeight} setHints={setHints} toast={toast} />
          )}
        </Box>
        <StatusBar
          hints={toolbar}
          toast={toastMsg}
        />
      </Box>
    </ThemeProvider>
  );
}

export function FirstRun({ onError }: { onError: string }) {
  return (
    <Box flexDirection="column" padding={1}>
      <Text>{onError}</Text>
    </Box>
  );
}

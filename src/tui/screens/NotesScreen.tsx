import { useBindings as useInput, MouseBox, Button, useMouseNavigation } from "../mouse.tsx";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { Box, Text } from "ink";
import { useListWindow } from "../useListWindow.ts";
import { useTheme } from "../useTheme.tsx";
import { Prompt } from "../components/Prompt.tsx";
import { NoteEditor } from "../components/NoteEditor.tsx";
import { useInputLock } from "../inputLock.ts";
import * as notes from "../../services/notes.ts";
import { loadState } from "../../platform/wsState.ts";
import type { OrderedNote } from "../../core/types.ts";

type Mode = "list" | "new" | "rename" | "search" | "confirm-delete";

function fmtDate(ms: number): string {
  const d = new Date(ms);
  return `${d.getMonth() + 1}/${d.getDate()}/${String(d.getFullYear()).slice(2)}`;
}

// First meaningful body line, stripped of markdown markers and the title itself.
function previewLine(text: string, title: string): string {
  for (const raw of text.split("\n")) {
    const line = raw.replace(/^#+\s*/, "").replace(/^[-*]\s+/, "").trim();
    if (!line || line === title) continue;
    return line;
  }
  return "";
}

function pad(s: string, w: number): string {
  return s.length >= w ? s.slice(0, w) : s + " ".repeat(w - s.length);
}

function NotesScreenImpl({
  ws,
  revision,
  active,
  height,
  width,
  suspendAndEdit,
  setHints,
  toast,
}: {
  ws: string;
  revision: number;
  active: boolean;
  height: number;
  width: number;
  suspendAndEdit: (path: string) => Promise<void>;
  setHints: (h: string) => void;
  toast: (t: string) => void;
}) {
  const c = useTheme();
  const [list, setList] = useState<OrderedNote[]>(() => notes.listOrderedNotes(ws));
  const [sel, setSel] = useState(0);
  const [mode, setMode] = useState<Mode>("list");
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState<{ path: string; name: string; text: string } | null>(null);
  const dailyNoteFile = `${loadState(ws).dailyNoteName}.md`;

  const openEditor = (path: string, name: string) => {
    try {
      setEditing({ path, name: name.replace(/\.md$/, ""), text: notes.readNote(path) });
    } catch {
      setEditing({ path, name: name.replace(/\.md$/, ""), text: "" });
    }
  };
  const saveEditor = (text: string) => {
    if (!editing) return;
    notes.writeNote(editing.path, text);
    setEditing(null);
    reload();
    toast("saved");
  };

  const reload = () => setList(notes.listOrderedNotes(ws));
  useEffect(reload, [ws, revision]);

  // One-line body preview per note, read lazily for the visible window and
  // cached by mtime so an unchanged note is never re-read from disk.
  const previewCache = useRef(new Map<string, { mtime: number; preview: string }>());
  const getPreview = (n: OrderedNote): string => {
    const hit = previewCache.current.get(n.path);
    if (hit && hit.mtime === n.modified) return hit.preview;
    let preview = "";
    try {
      preview = previewLine(notes.readNote(n.path), n.name.replace(/\.md$/, ""));
    } catch {
      preview = "";
    }
    previewCache.current.set(n.path, { mtime: n.modified, preview });
    return preview;
  };

  // Search matches note names AND contents (full text), showing the matching
  // line as a snippet for body/reference hits.
  const filtered = useMemo<Array<OrderedNote & { snippet?: string }>>(() => {
    const q = query.trim();
    if (!q) return list;
    const hits = new Map(notes.searchNotes(ws, q).map((h) => [h.name, h]));
    return list
      .filter((n) => hits.has(n.name))
      .map((n) => {
        const h = hits.get(n.name)!;
        return { ...n, snippet: h.title_match ? undefined : h.snippet };
      });
  }, [list, query, ws]);

  const selIdx = Math.min(sel, Math.max(0, filtered.length - 1));
  const current = filtered[selIdx];

  const openNote = (note: OrderedNote | undefined) => {
    if (!note) return;
    if (note.name === dailyNoteFile) void suspendAndEdit(note.path).then(reload);
    else openEditor(note.path, note.name);
  };
  const selectBy = (delta: number) => setSel((n) => Math.max(0, Math.min(filtered.length - 1, n + delta)));
  useMouseNavigation({forward: () => openNote(current)}, 1, active && !editing && mode === "list");
  useEffect(() => { if (active) setHints(!editing && mode === "list" ? "notes" : ""); }, [active, editing, mode, setHints]);

  useInput(
    (input, key) => {
      if (mode !== "list") return;
      const n = filtered.length;
      if (key.upArrow || input === "k") setSel((s) => (n ? (s - 1 + n) % n : 0));
      else if (key.downArrow || input === "j") setSel((s) => (n ? (s + 1) % n : 0));
      else if (input === "g") setSel(0);
      else if (input === "G") setSel(Math.max(0, n - 1));
      else if (key.pageDown) setSel((s) => Math.min(n - 1, s + 6));
      else if (key.pageUp) setSel((s) => Math.max(0, s - 6));
      else if (input === "n") setMode("new");
      else if (input === "r" && current) setMode("rename");
      else if (input === "d" && current) setMode("confirm-delete");
      else if (key.escape && query) { setQuery(""); setSel(0); }
      else if (input === "/") setMode("search");
      else if ((key.return || input === "e") && current) {
        openNote(current);
      }
      else if (input === "E" && current) {
        void suspendAndEdit(current.path).then(reload);
      }
    },
    { isActive: active && mode === "list" && !editing },
  );

  // Two body rows + a spacer per note; window the list around the selection.
  const per = 3;
  const viewNotes = Math.max(1, Math.floor((height - 1) / per));
  const {start, scroll} = useListWindow(filtered.length, selIdx, viewNotes);
  const shown = filtered.slice(start, start + viewNotes);

  if (editing) {
    return (
      <NoteEditor
        title={editing.name}
        initial={editing.text}
        height={height}
        width={width}
        onSave={saveEditor}
        onCancel={() => setEditing(null)}
      />
    );
  }

  return (
    <MouseBox flexDirection="column" height={height} width={width} onScroll={mode === "list" ? (d) => { scroll(d); selectBy(d); } : undefined}>
      {mode === "search" ? (
        <Prompt
          label="/"
          initial={query}
          onSubmit={(v) => {
            setQuery(v);
            setSel(0);
            setMode("list");
          }}
          onCancel={() => {
            setQuery("");
            setMode("list");
          }}
        />
      ) : mode === "new" ? (
        <Prompt
          label="new note:"
          onSubmit={(v) => {
            setMode("list");
            if (v.trim()) {
              const p = notes.createNote(ws, v.trim());
              reload();
              const idx = notes.listOrderedNotes(ws).findIndex((n) => n.path === p);
              if (idx >= 0) setSel(idx);
              openEditor(p, v.trim());
            }
          }}
          onCancel={() => setMode("list")}
        />
      ) : mode === "rename" && current ? (
        <Prompt
          label="rename:"
          initial={current.name.replace(/\.md$/, "")}
          onSubmit={(v) => {
            setMode("list");
            if (v.trim()) {
              notes.renameNote(ws, current.path, v.trim());
              reload();
              toast("renamed");
            }
          }}
          onCancel={() => setMode("list")}
        />
      ) : mode === "confirm-delete" && current ? (
        <ConfirmDelete
          name={current.name.replace(/\.md$/, "")}
          onYes={() => {
            notes.deleteNote(current.path);
            setMode("list");
            setSel((s) => Math.max(0, s - 1));
            reload();
            toast("deleted");
          }}
          onNo={() => setMode("list")}
        />
      ) : (
        <Box><Text color={c.muted}>{filtered.length} notes{query ? ` · "${query}" ` : ""}</Text>
          {query && <Button color={c.accentHi} onClick={() => { setQuery(""); setSel(0); }}>[Clear]</Button>}</Box>
      )}

      {filtered.length === 0 ? (
        <Text color={c.muted}>No notes yet. Press n to create one.</Text>
      ) : (
        shown.map((n, i) => {
          const isSel = n.path === current?.path;
          const title = n.name.replace(/\.md$/, "");
          const isDaily = n.name === dailyNoteFile;
          const snippet = isDaily
            ? n.path
            : n.snippet ?? getPreview(n);
          const titleLine = `${isSel ? "▸ " : "  "}${title}`;
          const subLine = isDaily ? `   ${snippet}` : `   ${fmtDate(n.modified)}  ${snippet}`;
          return (
            <MouseBox key={n.path} flexDirection="column" onClick={mode === "list" ? ({double}) => { setSel(start + i); if (double) openNote(n); } : undefined}>
              <Text
                bold
                color={isSel ? c.accentHi : c.text}
                backgroundColor={isSel ? c.bg3 : undefined}
                wrap="truncate"
              >
                {isSel ? pad(titleLine, width) : titleLine}
              </Text>
              <Text color={c.muted} backgroundColor={isSel ? c.bg3 : undefined} wrap="truncate">
                {isSel ? pad(subLine, width) : subLine}
              </Text>
              <Text> </Text>
            </MouseBox>
          );
        })
      )}
    </MouseBox>
  );
}

export const NotesScreen = memo(NotesScreenImpl);

function ConfirmDelete({ name, onYes, onNo }: { name: string; onYes: () => void; onNo: () => void }) {
  const c = useTheme();
  useInputLock();
  useMouseNavigation({back: onNo, leave: onNo, forward: () => {}}, 10);
  useInput((input, key) => {
    if (input === "y" || input === "Y") onYes();
    else if (input === "n" || input === "N" || key.escape) onNo();
  });
  return (
    <Box><Text color={c.bad}>Delete "{name}"? </Text><Button onClick={onNo}>[Cancel] </Button><Button color={c.bad} onClick={onYes}>[Delete]</Button></Box>
  );
}

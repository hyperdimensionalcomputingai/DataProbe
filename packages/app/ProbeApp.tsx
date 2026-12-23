import { GraphReview, type ReviewDraft } from "./GraphReview";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import {
  faArrowRight,
  faTriangleExclamation,
  faRotateLeft,
  faRotateRight,
  faShuffle,
  faCheck,
  faChevronDown,
  faChevronLeft,
  faChevronRight,
  faCode,
  faDiagramProject,
  faFolderOpen,
  faMagnifyingGlass,
  faPlay,
  faSliders,
  faTable,
  faXmark,
  faCircleNodes,
  faCircleInfo,
  faStop,
  faCopy,
  faGear,
  faSun,
  faMoon,
  faEllipsis,
  faPlus,
  faPen,
  faTrash,
  faFloppyDisk,
  faWandMagicSparkles,
  faIndent,
  faFileExport,
  faFileImport,
  faEraser,
  faBraille,
} from "@fortawesome/free-solid-svg-icons";
import { EmbeddingView, type EmbeddingFocusRequest } from "./EmbeddingView";
import { NavTooltip } from "./NavTooltip";
import { embeddingColumns, embeddingDimension } from "./embeddings";
import type {
  Appearance,
  Entity,
  Field,
  Graph,
  Mapping,
  Provider,
  QueryLanguage,
  QueryResult,
  RecordsQuery,
  Source,
  Table,
  Value,
  Workspace,
  Settings,
  MapFile,
  ProjectInfo,
  ProjectExport,
  QueryParameters,
  SavedQuery,
  CompiledExpansion,
  ExpansionPattern,
} from "./types";
import type { Layout } from "./layouts";
import { graphScope, layouts } from "./layouts";
import { entityName, iconFor, icons, palette, typeStyle } from "./appearance";
import { GraphCanvas } from "./GraphCanvas";
import { GraphStyles } from "./GraphStyles";
import { MapFileSettings } from "./MapFileSettings";
import { numericType } from "./map";
import { QueryEditor, type QueryMark } from "./QueryEditor";
import { QueryPrompt } from "./QueryPrompt";
import { PathPrompt } from "./PathPrompt";
import {
  DEFAULT_PATH_SETTINGS,
  pathRequest,
  routeFits,
  routeIds,
  routeOnStage,
  routeSummary,
  type PathResult,
  type PathSettings,
} from "./path-query";
import { ParameterValueInput } from "./ParameterValueInput";
import { DisplayLabels, VisualPanel } from "./VisualPanel";
import {
  checkVisual,
  collapseAdded,
  projectionRules,
  addSelectionGroup,
  type ExpansionAdded,
  type GroupRule,
  type VisualSettings,
} from "./graph-interactions";
import {
  formFields,
  checkedParameters,
  needsNode,
  nodeQueryDraft,
} from "./saved-query-forms";
import { SavedQueries } from "./SavedQueries";
import { AdvancedExpand } from "./AdvancedExpand";
import { filterGraph, mergeGraph, neighbourhoodView } from "./graph-data";
import { schemaGraph, schemaNodeId } from "./schema-graph";
import { SchemaTables } from "./SchemaTables";
import { ResultsTable, shownTab, type ResultsTab } from "./ResultsTable";
import { ValueView } from "./ValueView";
import { LocalTools } from "./LocalTools";
import { NeighborRead } from "./NeighborRead";
import type { PropertyRule } from "./exploration";
import {
  emptyLocalWork,
  readLocalWork,
  sourceScope,
  formatQuery,
  type LocalWork,
  type StoredView,
} from "./local-work";
import {
  ErrorText,
  shownError,
  type RpcError,
  type ShownError,
} from "./ErrorText";
import { InfoTip } from "./InfoTip";
import { usePopupDismissal } from "./popups";
import { isCapitalised, sortByCase } from "./sidebar-lists";

const APP_VERSION = "0.3.0";
// Each node is one read-only query; a run expands at most this many, and running again continues.
const EXPAND_ALL_LIMIT = 25;

const LAST_OPEN = "probe:last-open";
function systemTheme(): "light" | "dark" {
  try {
    return window.matchMedia?.("(prefers-color-scheme: light)").matches
      ? "light"
      : "dark";
  } catch {
    return "dark";
  }
}
const NEIGHBOR_LIMIT_NOTE =
  "Bounded by 100 paths and graph budget; more relationships may exist";
/** The node and edge ids an expansion added to the graph. */
function addedIds(before: Graph, next: Graph) {
  const nodes = new Set(before.nodes.map((n) => n.id)),
    edges = new Set(before.edges.map((e) => e.id));
  return {
    nodes: next.nodes.filter((n) => !nodes.has(n.id)).map((n) => n.id),
    edges: next.edges.filter((e) => !edges.has(e.id)).map((e) => e.id),
  };
}
const RECENT = "probe:recent";
type Recent = { project?: string; path?: string; name: string };
function readRecent(): Recent[] {
  try {
    const value = JSON.parse(localStorage.getItem(RECENT) ?? "[]");
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

/** A true/false sidebar preference, kept in this browser for every dataset. */
function useStoredFlag(key: string) {
  const [value, setValue] = useState(() => {
    try {
      return localStorage.getItem(key) === "true";
    } catch {
      return false;
    }
  });
  const set = (next: boolean) => {
    setValue(next);
    try {
      localStorage.setItem(key, String(next));
    } catch {
      // Unavailable storage only loses the preference.
    }
  };
  return [value, set] as const;
}

const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
const emptyGraph: Graph = { nodes: [], edges: [], truncated: false };
/** Time since the running query started; queries have no deadline, so this shows progress. */
function Elapsed() {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const start = Date.now();
    const timer = setInterval(
      () => setSeconds(Math.floor((Date.now() - start) / 1000)),
      1000,
    );
    return () => clearInterval(timer);
  }, []);
  return (
    <>
      Running · {Math.floor(seconds / 60)}:
      {String(seconds % 60).padStart(2, "0")}
    </>
  );
}

function starterQuery(mapping: Mapping | null): string {
  const edge = mapping?.edges[0],
    node = mapping?.nodes[0];
  return edge
    ? "MATCH path = (a)-[]-(b)\nRETURN path\nLIMIT 50"
    : node
      ? `MATCH (n:${node.label})\nRETURN n\nLIMIT 50`
      : "";
}
function starterSqlQuery(mapping: Mapping | null, tables: Table[]): string {
  const table = mapping?.nodes[0]?.table ?? tables[0]?.name;
  return table ? `SELECT *\nFROM ${table}\nLIMIT 50` : "";
}
type Sources = { root: string; sources: { name: string; path: string }[] };
type Selection =
  | { kind: "entity"; entity: Entity }
  | { kind: "type"; label: string }
  | { kind: "relationship"; label: string }
  | { kind: "table"; table: Table }
  | { kind: "row"; number: number; row: Record<string, Value>; fields: Field[] }
  | null;

// Leave room for the graph and both toolbars on short or zoomed windows.
const queryHeightLimit = () =>
  Math.max(110, Math.min(420, window.innerHeight - 430));

/** One application owns navigation and selection for both desktop and browser hosts. */
export function ProbeApp({ provider }: { provider: Provider }) {
  usePopupDismissal();
  const [settings, setSettings] = useState<Settings>(() => ({
      theme: systemTheme(),
      nodeLimit: 500,
      nodeDistance: 30,
      embeddingBudgetMib: 512,
    })),
    [navCollapsed, setNavCollapsed] = useState(
      () => window.matchMedia("(max-width: 820px)").matches,
    ),
    [settingsOpen, setSettingsOpen] = useState(false),
    [mapFile, setMapFile] = useState<MapFile | null>(null),
    [settingsReady, setSettingsReady] = useState(false);
  const [source, setSource] = useState<Source | null>(null),
    [graph, setGraph] = useState<Graph>(emptyGraph),
    [view, setView] = useState<"graph" | "schema" | "table" | "embeddings">(
      "graph",
    ),
    [embeddingFocus, setEmbeddingFocus] = useState<EmbeddingFocusRequest>(),
    [schemaView, setSchemaView] = useState<"graph" | "tables">(() => {
      try {
        return localStorage.getItem("dataprobe:schema-view") === "tables"
          ? "tables"
          : "graph";
      } catch {
        return "graph";
      }
    });
  const [sources, setSources] = useState<Sources | null>(null),
    [openDialog, setOpenDialog] = useState(false),
    [mappingDialog, setMappingDialog] = useState(false),
    [reviewDraft, setReviewDraft] = useState<ReviewDraft | null>(null),
    [reviewRequestId, setReviewRequestId] = useState<string | null>(null);
  const [recent, setRecent] = useState(readRecent),
    [notice, setNotice] = useState(""),
    [savedQueriesOpen, setSavedQueriesOpen] = useState(false),
    [savedQueriesDraft, setSavedQueriesDraft] = useState<SavedQuery[]>([]),
    [advancedExpandOpen, setAdvancedExpandOpen] = useState(false),
    [importDocument, setImportDocument] = useState<ProjectExport | null>(null),
    [projectLayouts, setProjectLayouts] = useState<
      Partial<Record<"schema" | "explore", Layout>>
    >({});
  const defaultSettings = useRef(settings);
  const [reviewStatus, setReviewStatus] = useState<{
    validated: boolean;
    newTables: string[];
  } | null>(null);
  const [selection, setSelection] = useState<Selection>(null),
    [inspector, setInspector] = useState(true),
    [queryLanguage, setQueryLanguage] = useState<QueryLanguage>("cypher"),
    [query, setQuery] = useState(""),
    [queryParameters, setQueryParameters] = useState<QueryParameters>({}),
    [sqlQuery, setSqlQuery] = useState(""),
    [sqlQueryParameters, setSqlQueryParameters] = useState<QueryParameters>({}),
    [lastResultLanguage, setLastResultLanguage] =
      useState<QueryLanguage>("cypher"),
    [queryOpen, setQueryOpen] = useState(
      () => !window.matchMedia("(max-height: 650px)").matches,
    ),
    [maxQueryHeight, setMaxQueryHeight] = useState(queryHeightLimit),
    [preferredQueryHeight, setQueryHeight] = useState(180);
  const queryHeight = Math.min(maxQueryHeight, preferredQueryHeight);
  useEffect(() => {
    const resize = () => setMaxQueryHeight(queryHeightLimit());
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);
  const [result, setResult] = useState<QueryResult | null>(null),
    [expandedGraph, setExpandedGraph] = useState(false),
    // Shown only while the graph it describes is still on screen.
    [expandNote, setExpandNote] = useState<{ graph: Graph; text: string }>(),
    [page, setPage] = useState(0),
    [busy, setBusy] = useState(""),
    [running, setRunning] = useState<string | null>(null),
    [formatNote, setFormatNote] = useState(""),
    [error, setError] = useState<ShownError>(""),
    [queryMark, setQueryMark] = useState<QueryMark | null>(null),
    [saveStatus, setSaveStatus] = useState("");
  const [drafts, setDrafts] = useState<Record<string, Appearance>>({});
  const [tablesOpen, setTablesOpen] = useStoredFlag(
      "probe:sidebar-tables-open",
    ),
    [caseSort, setCaseSort] = useStoredFlag("probe:sidebar-case-sort");
  const [hiddenTypes, setHiddenTypes] = useState<string[]>([]);
  const [expandedGroups, setExpandedGroups] = useState<string[]>([]),
    [expansions, setExpansions] = useState<Record<string, ExpansionAdded>>({}),
    [visualValues, setVisualValues] = useState<
      Record<string, Record<string, Value>>
    >({}),
    [parameterQuery, setParameterQuery] = useState<{
      saved: SavedQuery;
      node?: Entity;
    } | null>(null),
    [pathEnds, setPathEnds] = useState<[Entity, Entity] | null>(null),
    [pathSettings, setPathSettings] = useState(DEFAULT_PATH_SETTINGS),
    // `nodes` are the route nodes the merge kept; the highlight lasts while they are all shown.
    [route, setRoute] = useState<{
      ids: string[];
      nodes: string[];
      names: string;
    }>(),
    [editorFullscreen, setEditorFullscreen] = useState(false),
    [createQuery, setCreateQuery] = useState<Pick<
      SavedQuery,
      "query" | "parameters" | "nodeType" | "language"
    > | null>(null);
  const visualRequest = useRef<string | null>(null),
    visualCancelled = useRef(false);
  useEffect(() => {
    setVisualValues({});
  }, [graph, source?.sourceId]);
  const [localWork, setLocalWork] = useState<LocalWork>(emptyLocalWork),
    [localPanel, setLocalPanel] = useState<string | null>(null),
    [graphSearch, setGraphSearch] = useState(""),
    [hiddenIds, setHiddenIds] = useState<string[]>([]),
    [focus, setFocus] = useState<{
      name: string;
      hidden: string[];
      selection?: boolean;
    }>(),
    // Groups made from a selection are view-only for the session.
    [selectionGroups, setSelectionGroups] = useState<GroupRule[]>([]),
    [expandAllCancel, setExpandAllCancel] = useState<(() => void) | null>(null),
    [selectedIds, setSelectedIds] = useState<string[]>([]),
    [restoredPositions, setRestoredPositions] = useState<
      Record<string, { x: number; y: number }>
    >({});
  const [resultsTab, setResultsTab] = useState<ResultsTab>("records");
  const [propertyRules, setPropertyRules] = useState<PropertyRule[]>([]),
    [propertyField, setPropertyField] = useState(""),
    [propertyOperator, setPropertyOperator] =
      useState<PropertyRule["operator"]>("equals"),
    [propertyValue, setPropertyValue] = useState("");
  type ExplorationState = {
    graph: Graph;
    hiddenTypes: string[];
    hiddenIds: string[];
    focus?: { name: string; hidden: string[]; selection?: boolean };
    search: string;
    rules: PropertyRule[];
    selectedIds: string[];
    positions: Record<string, { x: number; y: number }>;
    expandedGroups: string[];
    expansions: Record<string, ExpansionAdded>;
    selectionGroups: GroupRule[];
  };
  const [explorePast, setExplorePast] = useState<ExplorationState[]>([]),
    [exploreFuture, setExploreFuture] = useState<ExplorationState[]>([]);
  const localWorkRef = useRef(localWork);
  localWorkRef.current = localWork;

  const visibleGraph = useMemo(
    () =>
      filterGraph(
        {
          ...graph,
          nodes: graph.nodes.map((n) => ({
            ...n,
            properties: { ...n.properties, ...visualValues[n.id] },
          })),
        },
        hiddenTypes,
        settings.nodeLimit,
        graphSearch,
        hiddenIds,
        propertyRules,
      ),
    [
      graph,
      visualValues,
      hiddenTypes,
      settings.nodeLimit,
      graphSearch,
      hiddenIds,
      propertyRules,
    ],
  );
  // The graph's Find and Filters also narrow the Nodes and Relationships tables.
  const entityTable =
    view === "table" && shownTab(resultsTab, result, graph) !== "records";
  const sourceRef = useRef(source);
  sourceRef.current = source;
  const graphRef = useRef(graph);
  graphRef.current = graph;
  const resultRef = useRef(result);
  resultRef.current = result;
  const generation = useRef(0),
    pageRead = useRef(0),
    saveQueue = useRef(Promise.resolve()),
    queuedSaves = useRef(0),
    saveTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>()),
    pendingSaves = useRef(
      new Map<
        string,
        { op: string; extra: Record<string, unknown>; sessionId: string }
      >(),
    ),
    queryLanguageRef = useRef<QueryLanguage>(queryLanguage),
    queryRef = useRef(query),
    sqlQueryRef = useRef(sqlQuery);
  queryLanguageRef.current = queryLanguage;
  queryRef.current = query;
  sqlQueryRef.current = sqlQuery;
  const queryParametersRef = useRef(queryParameters),
    sqlQueryParametersRef = useRef(sqlQueryParameters),
    autoExplore = useRef(false);
  const cancelledReview = useRef<string | null>(null);
  queryParametersRef.current = queryParameters;
  sqlQueryParametersRef.current = sqlQueryParameters;
  const activeQuery = queryLanguage === "sql" ? sqlQuery : query;
  const activeParameters =
    queryLanguage === "sql" ? sqlQueryParameters : queryParameters;
  const effective = useMemo(
    () =>
      source
        ? {
            ...source,
            workspace: {
              ...source.workspace,
              appearance: { ...source.workspace.appearance, ...drafts },
            },
          }
        : null,
    [source, drafts],
  );
  const request = async <T,>(op: string, extra: Record<string, unknown> = {}) =>
    provider.rpc<T>({ op, sessionId: sourceRef.current?.sessionId, ...extra });
  useEffect(() => {
    const compact = window.matchMedia("(max-width: 820px)");
    const resizeNavigation = () => setNavCollapsed(compact.matches);
    compact.addEventListener("change", resizeNavigation);
    return () => compact.removeEventListener("change", resizeNavigation);
  }, []);
  useEffect(() => {
    document.documentElement.dataset.theme = settings.theme;
  }, [settings.theme]);
  useEffect(() => {
    if (
      view === "graph" &&
      autoExplore.current &&
      !busy &&
      !running &&
      source?.mapping
    ) {
      autoExplore.current = false;
      void sample();
    }
  }, [view, busy, running, source?.sessionId, reviewStatus?.validated]);
  useEffect(() => {
    setReviewStatus(null);
    setReviewDraft(null);
    setReviewRequestId(null);
    if (!source) return;
    let cancelled = false;
    const requestId = crypto.randomUUID();
    const rpc = <T,>(op: string, extra: Record<string, unknown> = {}) =>
      provider.rpc<T>({ op, sessionId: source.sessionId, ...extra });
    void (async () => {
      try {
        const status = await rpc<{ validated: boolean; newTables: string[] }>(
          "review-status",
        );
        if (cancelled) return;
        setReviewStatus(status);
        if (status.validated) {
          setView("graph");
          return;
        }
        setReviewRequestId(requestId);
        const draft = await rpc<ReviewDraft>("review-prepare", { requestId });
        if (cancelled) return;
        if (cancelledReview.current === requestId) {
          setView("schema");
          return;
        }
        // Ambiguous endpoint guesses open the review so the user can confirm them.
        if (
          draft.validationId &&
          !draft.findings?.length &&
          !draft.guesses?.length
        ) {
          setReviewRequestId(null);
          const accepted = await rpc<Source>("review-accept", {
            validationId: draft.validationId,
          });
          if (!cancelled) {
            setMappingDialog(false);
            acceptSource(accepted);
          }
        } else {
          setReviewDraft(draft);
          setView("schema");
          setMappingDialog(true);
        }
      } catch (e) {
        if (!cancelled) {
          if (cancelledReview.current === requestId) {
            setView("schema");
            return;
          }
          setError(String(e));
          setMappingDialog(true);
        }
      } finally {
        if (!cancelled) setReviewRequestId(null);
      }
    })();
    return () => {
      cancelled = true;
      void rpc("cancel", { requestId });
    };
  }, [source?.sessionId]);
  useEffect(() => {
    provider
      .rpc<MapFile>({ op: "map-file" })
      .then(setMapFile)
      .catch(() => {}); // Map shows a plain background without a readable file.
    provider
      .rpc<Settings>({ op: "settings" })
      .then((value) => {
        // shortcut: the next settings save stores the resolved theme, so the app stops following the OS; keep "system" there if users ask.
        const effective =
          (value.theme as string) === "system"
            ? { ...value, theme: systemTheme() }
            : value;
        setSettings(effective);
        defaultSettings.current = effective;
        setSettingsReady(true);
        void reopenLast();
      })
      .catch((e) => setError(String(e)));
    provider
      .rpc<Sources>({ op: "sources" })
      .then(setSources)
      .catch((e) => setError(String(e)));
    return () => {
      for (const timer of saveTimers.current.values()) clearTimeout(timer);
    };
  }, [provider]);
  /** Drain debounced edits before changing sources or projects. Failed writes stay retryable. */
  async function flushSaves() {
    for (const key of pendingSaves.current.keys()) enqueueSave(key);
    await saveQueue.current;
    if (pendingSaves.current.size)
      throw new Error(
        "Some changes could not be saved. Retry before switching projects.",
      );
  }
  function enqueueSave(key: string) {
    clearTimeout(saveTimers.current.get(key));
    const edit = pendingSaves.current.get(key);
    if (!edit) return;
    pendingSaves.current.delete(key);
    queuedSaves.current++;
    saveQueue.current = saveQueue.current.then(async () => {
      try {
        const current = sourceRef.current;
        if (!current || current.sessionId !== edit.sessionId) return;
        const workspace = await provider.rpc<Workspace>({
          op: edit.op,
          ...edit.extra,
          sessionId: edit.sessionId,
          revision: current.workspace.revision,
        });
        if (sourceRef.current?.sessionId !== edit.sessionId) return;
        // Edits still waiting to save are newer than this server copy, so keep them on top.
        for (const waiting of pendingSaves.current.values())
          if (
            waiting.op === "preferences" &&
            waiting.sessionId === edit.sessionId
          )
            Object.assign(workspace, waiting.extra);
        sourceRef.current = { ...sourceRef.current, workspace };
        setSource(sourceRef.current);
        const pending = pendingSaves.current.size;
        const saving = pending || queuedSaves.current > 1;
        setSaveStatus((previous) =>
          pending && previous.startsWith("Unsaved")
            ? previous
            : saving
              ? "Saving…"
              : "Saved",
        );
      } catch (error) {
        if (!pendingSaves.current.has(key)) pendingSaves.current.set(key, edit);
        setSaveStatus("Unsaved · retry");
        setError(String(error));
      } finally {
        queuedSaves.current--;
      }
    });
  }
  function scheduleSave(
    key: string,
    op: string,
    extra: Record<string, unknown>,
  ) {
    const sessionId = sourceRef.current?.sessionId;
    if (!sessionId) return;
    setSaveStatus((previous) =>
      previous.startsWith("Unsaved") ? previous : "Saving…",
    );
    clearTimeout(saveTimers.current.get(key));
    pendingSaves.current.set(key, { op, extra, sessionId });
    saveTimers.current.set(
      key,
      setTimeout(() => enqueueSave(key), 450),
    );
  }
  function acceptSource(value: Source) {
    const local = readLocalWork(value.workspace.workbench);
    setExplorePast([]);
    setExploreFuture([]);
    setPropertyRules([]);
    setExpandedGroups([]);
    setExpansions({});
    setSelectionGroups([]);
    setRoute(undefined);
    setParameterQuery(null);
    setLocalWork(local);
    localWorkRef.current = local;
    setLocalPanel(null);
    setGraphSearch("");
    setHiddenIds([]);
    setSelectedIds([]);
    setRestoredPositions({});

    sourceRef.current = value;
    setSource(value);
    const entry: Recent = value.project
      ? { project: value.project.id, name: value.project.name }
      : { path: value.path, name: value.name };
    const nextRecent = [
      entry,
      ...readRecent().filter(
        (r) => (r.project ?? r.path) !== (entry.project ?? entry.path),
      ),
    ].slice(0, 5);
    setRecent(nextRecent);
    try {
      localStorage.setItem(
        LAST_OPEN,
        JSON.stringify(
          value.project ? { project: value.project.id } : { path: value.path },
        ),
      );
      localStorage.setItem(RECENT, JSON.stringify(nextRecent));
    } catch {
      /* Reopening on start is a convenience when browser storage is unavailable. */
    }
    setSettings(value.workspace.settings ?? defaultSettings.current);
    const savedLayouts = { ...value.workspace.layouts };
    if (!value.project) {
      for (const view of ["schema", "explore"] as const) {
        try {
          const saved = localStorage.getItem(
            `graph-layout-mode:${graphScope(value, view === "schema")}`,
          ) as Layout;
          if (layouts.includes(saved)) savedLayouts[view] = saved;
        } catch {
          /* Legacy preferences are optional when browser storage is unavailable. */
        }
      }
    }
    setProjectLayouts(savedLayouts);
    setSavedQueriesDraft(value.workspace.savedQueries ?? []);
    setGraph(emptyGraph);
    setHiddenTypes([]);
    setResult(null);
    setExpandedGraph(false);
    setDrafts({});
    setSelection(null);
    setView("schema");
    setOpenDialog(false);
    setSaveStatus("");
    setRunning(null);
    setQuery(value.workspace.query ?? starterQuery(value.mapping));
    const restoredParameters = value.workspace.queryParameters ?? {};
    queryParametersRef.current = restoredParameters;
    setQueryParameters(restoredParameters);
    const restoredSql =
      value.workspace.sqlQuery ?? starterSqlQuery(value.mapping, value.tables);
    sqlQueryRef.current = restoredSql;
    setSqlQuery(restoredSql);
    const restoredSqlParameters = value.workspace.sqlQueryParameters ?? {};
    sqlQueryParametersRef.current = restoredSqlParameters;
    setSqlQueryParameters(restoredSqlParameters);
    setLastResultLanguage("cypher");
    autoExplore.current = !value.workspace.query && !!value.mapping;
  }
  /** Reopen the last dataset or project silently; a moved or deleted one leaves the empty state. */
  async function reopenLast() {
    let last: { project?: string; path?: string } | null = null;
    try {
      last = JSON.parse(localStorage.getItem(LAST_OPEN) ?? "null");
    } catch {
      return;
    }
    if (!last || sourceRef.current) return;
    // An open the user starts meanwhile bumps the ticket and wins over this silent reopen.
    const ticket = generation.current;
    try {
      const value = await provider.rpc<Source>(
        last.project
          ? { op: "project-open", id: last.project }
          : { op: "open", path: last.path },
      );
      if (ticket !== generation.current || sourceRef.current) return;
      generation.current++;
      acceptSource(value);
      setNotice(`Reopened ${value.project?.name ?? value.name}`);
      setTimeout(() => setNotice(""), 5000);
    } catch {
      /* The empty state is the fallback; no banner for a stale reopen. */
    }
  }
  /** Back to the start screen; forgetting LAST_OPEN keeps a reload there too. */
  function resetSource() {
    generation.current++;
    sourceRef.current = null;
    setSource(null);
    setGraph(emptyGraph);
    setResult(null);
    setSelection(null);
    setRunning(null);
    setNotice("");
    setSettings(defaultSettings.current);
    try {
      localStorage.removeItem(LAST_OPEN);
    } catch {
      /* Nothing reopens without browser storage anyway. */
    }
  }
  async function closeSource() {
    setBusy("Closing dataset");
    try {
      await flushSaves();
      await provider.rpc({ op: "close" });
      resetSource();
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy("");
    }
  }
  function openRecent(entry: Recent) {
    (entry.project
      ? projectAction("project-open", { id: entry.project })
      : openSource(entry.path!)
    ).catch((e) => setError(String(e)));
  }
  async function openSource(path: string) {
    setBusy("Opening source");
    setError("");
    setNotice("");
    let ticket = generation.current;
    try {
      await flushSaves();
      ticket = ++generation.current;
      const value = await provider.rpc<Source>({ op: "open", path });
      if (ticket !== generation.current) return;
      acceptSource(value);
    } catch (e) {
      if (ticket === generation.current) setError(String(e));
    } finally {
      if (ticket === generation.current) setBusy("");
    }
  }
  async function projectAction(op: string, extra: Record<string, unknown>) {
    setBusy("Updating project");
    setNotice("");
    try {
      await flushSaves();
      const value = await request<Source | ProjectInfo | null>(op, {
        ...extra,
        ...(op === "project-create"
          ? {
              settings,
              query,
              queryParameters,
              layouts: projectLayouts,
              workbench: localWorkRef.current,
              visual: sourceRef.current?.workspace.visual,
            }
          : {}),
      });
      if (["project-open", "project-create"].includes(op)) {
        generation.current++;
        if (op === "project-create") {
          const next = value as Source;
          sourceRef.current = next;
          setSource(next);
          try {
            localStorage.setItem(
              LAST_OPEN,
              JSON.stringify({ project: next.project!.id }),
            );
          } catch {
            /* Reopening is optional when browser storage is unavailable. */
          }
        } else {
          acceptSource(value as Source);
        }
        setOpenDialog(false);
      } else if (op === "project-import") {
        generation.current++;
        acceptSource(value as Source);
        setImportDocument(null);
        setOpenDialog(false);
        setSettingsOpen(false);
      } else if (
        op === "project-rename" &&
        sourceRef.current?.project?.id === extra.id
      ) {
        sourceRef.current = {
          ...sourceRef.current!,
          project: value as ProjectInfo,
        };
        setSource(sourceRef.current);
      } else if (
        op === "project-delete" &&
        sourceRef.current?.project?.id === extra.id
      ) {
        resetSource();
      }
      if (op === "project-delete") {
        const kept = readRecent().filter((r) => r.project !== extra.id);
        setRecent(kept);
        try {
          localStorage.setItem(RECENT, JSON.stringify(kept));
        } catch {
          /* The in-memory list is already updated. */
        }
      }
    } finally {
      setBusy("");
    }
  }
  async function reloadProject() {
    const project = sourceRef.current?.project;
    if (!project) return;
    setBusy("Reloading project");
    try {
      await saveQueue.current;
      const value = await provider.rpc<Source>({
        op: "project-open",
        id: project.id,
      });
      for (const timer of saveTimers.current.values()) clearTimeout(timer);
      pendingSaves.current.clear();
      generation.current++;
      acceptSource(value);
      setError("");
    } catch (error) {
      setError(String(error));
    } finally {
      setBusy("");
    }
  }
  async function exportProject() {
    const project = sourceRef.current?.project;
    if (!project || !provider.saveJsonFile) return;
    await flushSaves();
    const document = await provider.rpc<ProjectExport>({
      op: "project-export",
      id: project.id,
    });
    await provider.saveJsonFile(
      project.name,
      JSON.stringify(document, null, 2),
    );
  }
  async function beginImport() {
    if (!provider.readJsonFile) return;
    const text = await provider.readJsonFile();
    if (text === null) return;
    const document = JSON.parse(text) as ProjectExport;
    if (
      document.format !== "dataprobe-project" ||
      document.version !== 1 ||
      typeof document.name !== "string" ||
      typeof document.sourcePath !== "string" ||
      !document.workspace
    )
      throw new Error("Choose a version 1 HDC Graph project JSON file");
    setImportDocument(document);
    setOpenDialog(false);
    setSettingsOpen(false);
  }
  /** The editor text and bindings kept for `language`. */
  function definitionFor(language: QueryLanguage) {
    return language === "sql"
      ? {
          query: sqlQueryRef.current,
          parameters: sqlQueryParametersRef.current,
        }
      : { query: queryRef.current, parameters: queryParametersRef.current };
  }
  /** Puts a query in its language's editor and shows that editor. */
  function setQueryDefinition(
    value: string,
    parameters: QueryParameters,
    language: QueryLanguage = "cypher",
  ) {
    if (queryLanguageRef.current !== language) {
      setQueryLanguage(language);
      queryLanguageRef.current = language;
      setQueryMark(null);
    }
    if (language === "sql") {
      setSqlQuery(value);
      sqlQueryRef.current = value;
      setSqlQueryParameters(parameters);
      sqlQueryParametersRef.current = parameters;
      if (sourceRef.current?.project)
        scheduleSave("sql-query", "preferences", {
          sqlQuery: value,
          sqlQueryParameters: parameters,
        });
    } else {
      setQuery(value);
      queryRef.current = value;
      setQueryParameters(parameters);
      queryParametersRef.current = parameters;
      if (sourceRef.current?.project)
        scheduleSave("query", "preferences", {
          query: value,
          queryParameters: parameters,
        });
    }
    autoExplore.current = false;
  }
  function switchQueryLanguage(next: QueryLanguage) {
    if (queryLanguageRef.current === next) {
      setQueryOpen((open) => !open);
      return;
    }
    setQueryLanguage(next);
    queryLanguageRef.current = next;
    setQueryOpen(true);
    setQueryMark(null);
    if (next === "sql" && !sqlQueryRef.current.trim() && sourceRef.current) {
      const starter = starterSqlQuery(
        sourceRef.current.mapping,
        sourceRef.current.tables,
      );
      if (starter)
        setQueryDefinition(starter, sqlQueryParametersRef.current, "sql");
    }
  }
  const formatNoteTimer = useRef(0);
  function formatCurrentQuery() {
    const lang = queryLanguageRef.current,
      { query: current, parameters: params } = definitionFor(lang);
    const formatted = formatQuery(current, lang);
    if (formatted === current) {
      setFormatNote("Already formatted");
      clearTimeout(formatNoteTimer.current);
      formatNoteTimer.current = window.setTimeout(
        () => setFormatNote(""),
        1500,
      );
    } else setQueryDefinition(formatted, params, lang);
  }
  function changeQuery(value: string) {
    const lang = queryLanguageRef.current,
      params = definitionFor(lang).parameters;
    setQueryDefinition(value, params, lang);
    if (localWorkRef.current.activeTab)
      updateLocalWork({
        ...localWorkRef.current,
        tabs: localWorkRef.current.tabs.map((t) =>
          t.id === localWorkRef.current.activeTab
            ? {
                ...t,
                language: lang,
                query: value,
                parameters: structuredClone(params),
              }
            : t,
        ),
      });
  }
  function openExplore() {
    setView("graph");
  }
  function loadSavedQuery(saved: SavedQuery) {
    setQueryOpen(true);
    setQueryDefinition(saved.query, saved.parameters, saved.language);
    setSavedQueriesOpen(false);
  }
  function runSavedQuery(saved: SavedQuery, node?: Entity) {
    if (Object.keys(formFields(saved)).length) {
      setParameterQuery({ saved, node });
      setSavedQueriesOpen(false);
      return;
    }
    executeSavedQuery(
      saved,
      checkedParameters(saved, saved.parameters, node),
      node,
    );
  }
  function executeSavedQuery(
    saved: SavedQuery,
    parameters: QueryParameters,
    node?: Entity,
  ) {
    if (node && needsNode(saved)) {
      const m = sourceRef.current?.mapping?.nodes.find(
          (n) => n.label === node.label,
        ),
        type = sourceRef.current?.tables
          .find((t) => t.name === m?.table)
          ?.fields.find((f) => f.name === m?.key)?.dataType;
      parameters.nodeKey = {
        type: type && /^(U?Int)/.test(type) ? "integer" : "string",
        value: String(node.key),
      };
    }
    setParameterQuery(null);
    setSavedQueriesOpen(false);
    // A node's query adds to the canvas like Expand; a global one replaces it like Run query.
    if (node) return void addSavedQuery(saved, parameters, node);
    const lang = saved.language ?? "cypher";
    setQueryDefinition(saved.query, parameters, lang);
    void run({
      language: lang,
      query: saved.query,
      parameters,
      savedQueryId: saved.id,
    });
  }
  async function addSavedQuery(
    saved: SavedQuery,
    parameters: QueryParameters,
    node: Entity,
  ) {
    if (running || busy) return;
    const ticket = generation.current,
      id = crypto.randomUUID();
    // `running` (not `busy`) so the Run query button becomes Cancel.
    setRunning(id);
    setError("");
    try {
      await flushSaves();
      const value = await request<QueryResult>("query", {
        query: saved.query,
        parameters,
        purpose: "preview",
        requestId: id,
        savedQueryId: saved.id,
        contextEntityId: node.id,
      });
      if (ticket !== generation.current) return;
      const added = addExpandedGraph(value.graph);
      setNotice(
        `${saved.name}: added ${added.nodes} nodes and ${added.edges} relationships${added.limited ? " (node limit reached)" : ""}`,
      );
      setTimeout(() => setNotice(""), 5000);
    } catch (e) {
      if (ticket === generation.current) setError(String(e));
    } finally {
      if (ticket === generation.current) setRunning(null);
    }
  }
  /** A search across every relationship type in the query slot; the route merges in like Expand. */
  async function findPath(from: Entity, to: Entity, chosen: PathSettings) {
    setPathEnds(null);
    setPathSettings(chosen);
    if (running || busy || !source) return;
    const ticket = generation.current,
      id = crypto.randomUUID(),
      names = `${entityName(from, source)} and ${entityName(to, source)}`;
    // `running` (not `busy`) so the Run query button becomes Cancel.
    setRunning(id);
    setError("");
    try {
      const value = await request<PathResult>("path", {
        path: pathRequest(from, to, chosen),
        requestId: id,
      });
      if (ticket !== generation.current) return;
      if (!value.graph.nodes.length) {
        setRoute(undefined);
        setExpandNote({
          graph: graphRef.current,
          text: routeSummary(value, chosen, names),
        });
        return;
      }
      if (!routeFits(graphRef.current, value.graph, settings.nodeLimit)) {
        setRoute(undefined);
        setExpandNote({
          graph: graphRef.current,
          text: `${routeSummary(value, chosen, names)} · the route does not fit within the node limit; clear the stage or raise the limit`,
        });
        return;
      }
      addExpandedGraph(value.graph);
      const ids = routeIds(value.graph),
        onRoute = new Set(ids);
      setHiddenIds((v) => v.filter((x) => !onRoute.has(x)));
      setRoute({ ids, nodes: value.graph.nodes.map((n) => n.id), names });
      setExpandNote({
        graph: graphRef.current,
        text: routeSummary(value, chosen, names),
      });
    } catch (e) {
      if (ticket === generation.current) setError(String(e));
    } finally {
      if (ticket === generation.current) setRunning(null);
    }
  }
  function undoView() {
    if (!explorePast.length) return;
    const snapshot = explorationState();
    setExploreFuture((f) => [snapshot, ...f].slice(0, 10));
    setExplorePast((p) => p.slice(0, -1));
    applyExploration(explorePast[explorePast.length - 1]);
  }
  function clearStage() {
    autoExplore.current = false;
    rememberExploration();
    applyExploration({
      ...explorationState(),
      graph: emptyGraph,
      hiddenTypes: [],
      hiddenIds: [],
      search: "",
      rules: [],
      selectedIds: [],
      expandedGroups: [],
      expansions: {},
    });
    setSelection(null);
    setExpandedGraph(false);
  }
  function updateVisual(visual: VisualSettings) {
    const current = sourceRef.current;
    if (!current) return;
    try {
      checkVisual(current, visual);
    } catch (e) {
      setError(String(e));
      return;
    }
    rememberExploration();
    const next = { ...current, workspace: { ...current.workspace, visual } };
    sourceRef.current = next;
    setSource(next);
    setExpandedGroups([]);
    if (
      JSON.stringify(current.workspace.visual?.properties || []) !==
      JSON.stringify(visual.properties)
    )
      setVisualValues({});
    if (current.project) scheduleSave("visual", "preferences", { visual });
  }
  async function applyVisual() {
    const current = sourceRef.current;
    if (!current || running || busy) return;
    const ticket = generation.current,
      values: Record<string, Record<string, Value>> = {};
    visualCancelled.current = false;
    setBusy("Computing virtual properties");
    setError("");
    try {
      await flushSaves();
      const rules = projectionRules(effective || current);
      for (const rule of rules) {
        const nodes = graphRef.current.nodes.filter(
          (n) => n.label === rule.label,
        );
        for (let offset = 0; offset < nodes.length; offset += 60) {
          if (visualCancelled.current)
            throw new Error("Visual calculation cancelled");
          const batch = nodes.slice(offset, offset + 60);
          const compiled = await request<CompiledExpansion>("visual-compile", {
            label: rule.label,
            entityIds: batch.map((n) => n.id),
            expression: rule.expression,
          });
          const id = crypto.randomUUID();
          visualRequest.current = id;
          const result = await request<QueryResult>("query", {
            ...compiled,
            purpose: "preview",
            requestId: id,
          });
          if (ticket !== generation.current) return;
          const byKey = new Map(
            batch.map((n) => [JSON.stringify(n.key), n.id]),
          );
          for (const row of result.rows) {
            const id = byKey.get(JSON.stringify(row.key));
            if (id) values[id] = { ...values[id], [rule.name]: row.value };
          }
        }
      }
      if (ticket === generation.current) setVisualValues(values);
    } catch (e) {
      if (ticket === generation.current) setError(String(e));
    } finally {
      visualRequest.current = null;
      if (ticket === generation.current) setBusy("");
    }
  }
  function cancelVisual() {
    visualCancelled.current = true;
    if (visualRequest.current)
      void request("cancel", { requestId: visualRequest.current });
  }
  /** "neighbourhood" also hides (not removes) every node more than one relationship away. */
  async function expandNode(entity: Entity, mode?: "reveal" | "neighbourhood") {
    if (running || busy) return;
    if (expansions[entity.id] && !mode) {
      rememberExploration();
      const next = collapseAdded(
        graphRef.current,
        expansions[entity.id],
        Object.entries(expansions)
          .filter(([id]) => id !== entity.id)
          .map(([, v]) => v),
      );
      setGraph(next);
      graphRef.current = next;
      setExpansions((current) => {
        const next = { ...current };
        delete next[entity.id];
        return next;
      });
      return;
    }
    const ticket = generation.current;
    setBusy("Reading neighboring records");
    setError("");
    try {
      const compiled = await request<CompiledExpansion>("neighbor-compile", {
        label: entity.label,
        entityId: entity.id,
      });
      const incoming = await previewExpansion(compiled);
      if (ticket !== generation.current) return;
      rememberExploration();
      const before = graphRef.current,
        next = mergeGraph(
          before,
          incoming.graph,
          settings.nodeLimit,
          mode === "neighbourhood",
        );
      const addition = addedIds(before, next);
      setExpansions((current) => ({
        ...current,
        [entity.id]: {
          nodes: [
            ...new Set([
              ...(current[entity.id]?.nodes || []),
              ...addition.nodes,
            ]),
          ],
          edges: [
            ...new Set([
              ...(current[entity.id]?.edges || []),
              ...addition.edges,
            ]),
          ],
        },
      }));
      setGraph(next);
      graphRef.current = next;
      setExpandedGraph(true);
      const name = source ? entityName(entity, source) : entity.label;
      if (mode === "neighbourhood") {
        const view = neighbourhoodView(
          next,
          entity.id,
          hiddenIds,
          activeFocus?.hidden,
        );
        setHiddenIds(view.hiddenIds);
        setFocus(
          view.focused.length ? { name, hidden: view.focused } : undefined,
        );
        if (!view.focused.length)
          setExpandNote({
            graph: next,
            text: `Every shown record is a neighbour of ${name}`,
          });
      } else if (!addition.nodes.length && !addition.edges.length)
        setExpandNote({ graph: next, text: `No new connections for ${name}` });
      if (mode === "reveal") {
        const ids = new Set(
          incoming.graph.nodes
            .map((n) => n.id)
            .concat(incoming.graph.edges.map((e) => e.id)),
        );
        setHiddenIds((v) => v.filter((id) => !ids.has(id)));
        setHiddenTypes([]);
        setGraphSearch("");
        setPropertyRules([]);
      }
      if (incoming.truncated)
        setExpandNote({
          graph: next,
          text: NEIGHBOR_LIMIT_NOTE,
        });
    } catch (e) {
      if (ticket === generation.current) setError(String(e));
    } finally {
      if (ticket === generation.current) setBusy("");
    }
  }
  /** Expands each node in turn through the read-only expand path, as one Undo step. */
  async function expandAll(entities: Entity[]) {
    if (running || busy) return;
    const todo = entities
      .filter((e) => !expansions[e.id])
      .slice(0, EXPAND_ALL_LIMIT);
    if (!todo.length) {
      setExpandNote({
        graph: graphRef.current,
        text: "Every selected node is already expanded",
      });
      return;
    }
    const ticket = generation.current,
      before = explorationState(),
      added = { ...expansions };
    // Anything else that replaces the graph (Undo, a new query) ends the run without recording it.
    let expected = graphRef.current,
      cancelled = false,
      requestId = "",
      truncated = false,
      done = 0;
    setExpandAllCancel(() => () => {
      cancelled = true;
      if (requestId) void request("cancel", { requestId });
    });
    setError("");
    // One Undo step for the run, recorded before it starts so a view change made meanwhile
    // (Hide selected, a filter) lands after it in the history.
    setExplorePast((p) => [...p.slice(-9), before]);
    setExploreFuture([]);
    try {
      for (const entity of todo) {
        if (cancelled) break;
        setBusy(`Expanding ${done + 1} of ${todo.length}`);
        const compiled = await request<CompiledExpansion>("neighbor-compile", {
          label: entity.label,
          entityId: entity.id,
        });
        const stale = () =>
          cancelled ||
          ticket !== generation.current ||
          graphRef.current !== expected;
        if (stale()) break;
        requestId = crypto.randomUUID();
        const incoming = await previewExpansion(compiled, requestId);
        requestId = "";
        if (stale()) break;
        const current = graphRef.current,
          next = mergeGraph(current, incoming.graph, settings.nodeLimit);
        const addition = (added[entity.id] = addedIds(current, next));
        truncated ||= !!(incoming.truncated || next.truncated);
        graphRef.current = expected = next;
        setGraph(next);
        // Graph and expansion records change together, so any snapshot taken mid-run is consistent.
        setExpansions((current) => ({ ...current, [entity.id]: addition }));
        setExpandedGraph(true);
        done++;
      }
    } catch (e) {
      if (!cancelled && ticket === generation.current) setError(String(e));
    } finally {
      setExpandAllCancel(null);
      if (ticket === generation.current) {
        setBusy("");
        // A run that changed nothing leaves no Undo step, unless something was recorded after it.
        if (!done)
          setExplorePast((p) =>
            p[p.length - 1] === before ? p.slice(0, -1) : p,
          );
        if (done && graphRef.current === expected) {
          const rest = entities.filter((e) => !added[e.id]).length;
          setExpandNote({
            graph: graphRef.current,
            text: `Expanded ${done} of ${todo.length} selected nodes${rest ? ` · ${rest} not expanded, run again for the rest` : ""}${truncated ? ` · ${NEIGHBOR_LIMIT_NOTE}` : ""}`,
          });
        }
      }
    }
  }
  // Derived from the hidden records, so Undo, Restore hidden records and a new graph all end the view.
  const nodeQueries =
    selection?.kind === "entity"
      ? savedQueriesDraft.filter((q) => q.nodeType === selection.entity.label)
      : [];
  // Selection groups come first, so a node chosen for one leaves its property group.
  const groupRules = useMemo(
    () => [...selectionGroups, ...(source?.workspace.visual?.groups || [])],
    [selectionGroups, source?.workspace.visual?.groups],
  );
  // Undo of a merge that added only a relationship leaves both nodes, so relationships count too.
  const shownRoute =
    route && routeOnStage(graph, route.ids) ? route : undefined;
  // Type, search and property filters can hide part of a drawn route; the notice says so.
  const visibleIds = new Set(
      [...visibleGraph.nodes, ...visibleGraph.edges].map((e) => e.id),
    ),
    routeFiltered = !!shownRoute?.ids.some((id) => !visibleIds.has(id));
  // Once Undo removes part of the route it ends, so a later graph can't bring it back.
  useEffect(() => {
    if (route && !shownRoute) setRoute(undefined);
  }, [route, shownRoute]);
  const hiddenSet = new Set(hiddenIds),
    activeFocus = focus?.hidden.every((id) => hiddenSet.has(id))
      ? focus
      : undefined;
  function updateSavedQueries(queries: SavedQuery[]) {
    setSavedQueriesDraft(queries);
    if (sourceRef.current?.project)
      scheduleSave("savedQueries", "preferences", { savedQueries: queries });
  }
  async function previewExpansion(
    compiled: CompiledExpansion,
    requestId: string = crypto.randomUUID(),
  ) {
    const ticket = generation.current;
    const value = await request<QueryResult>("query", {
      query: compiled.query,
      parameters: compiled.parameters,
      purpose: "preview",
      requestId,
    });
    if (ticket !== generation.current)
      throw new Error(
        "Source changed during preview; open Query Builder again",
      );
    return value;
  }
  function addExpandedGraph(incoming: Graph) {
    autoExplore.current = false;
    rememberExploration();
    const current = graphRef.current;
    const next = mergeGraph(current, incoming, settings.nodeLimit);
    graphRef.current = next;
    setGraph(next);
    setExpandedGraph(true);
    setView("graph");
    return {
      nodes: next.nodes.length - current.nodes.length,
      edges: next.edges.length - current.edges.length,
      limited:
        new Set([...current.nodes, ...incoming.nodes].map((node) => node.id))
          .size > next.nodes.length ||
        new Set([...current.edges, ...incoming.edges].map((edge) => edge.id))
          .size > next.edges.length,
    };
  }
  function explorationState(): ExplorationState {
    return {
      graph: graphRef.current,
      hiddenTypes: [...hiddenTypes],
      hiddenIds: [...hiddenIds],
      focus,
      search: graphSearch,
      rules: structuredClone(propertyRules),
      selectedIds: [...selectedIds],
      positions: structuredClone(restoredPositions),
      expandedGroups: [...expandedGroups],
      expansions: structuredClone(expansions),
      selectionGroups,
    };
  }
  function rememberExploration() {
    const snapshot = explorationState();
    setExplorePast((p) => [...p.slice(-9), snapshot]);
    setExploreFuture([]);
  }
  function applyExploration(state: ExplorationState) {
    setGraph(state.graph);
    graphRef.current = state.graph;
    setHiddenTypes(state.hiddenTypes);
    setHiddenIds(state.hiddenIds);
    setFocus(state.focus);
    setGraphSearch(state.search);
    setPropertyRules(state.rules);
    setSelectedIds(state.selectedIds);
    setRestoredPositions(state.positions);
    setExpandedGroups(state.expandedGroups);
    setExpansions(state.expansions);
    setSelectionGroups(state.selectionGroups);
    setExpandedGraph(true);
  }
  function updateLocalWork(next: LocalWork) {
    const checked = readLocalWork(next);
    setLocalWork(checked);
    localWorkRef.current = checked;
    if (sourceRef.current?.project)
      scheduleSave("local-work", "preferences", { workbench: checked });
  }
  function recordQuery(
    status: string,
    definition: CompiledExpansion | undefined,
    details: { elapsedMs?: number; totalRows?: number; error?: string },
  ) {
    const current = sourceRef.current;
    if (!current) return;
    const lang = definition?.language ?? queryLanguageRef.current,
      typed = definitionFor(lang);
    const next = {
      ...localWorkRef.current,
      history: [
        {
          id: crypto.randomUUID(),
          time: new Date().toISOString(),
          language: lang,
          query: definition?.query ?? typed.query,
          parameters: structuredClone(
            definition?.parameters ?? typed.parameters,
          ),
          sourceId: current.sourceId,
          publicationId: null,
          scope: sourceScope(current),
          status,
          ...details,
          ...(details.error ? { error: details.error.slice(0, 2000) } : {}),
        },
        ...localWorkRef.current.history,
      ].slice(0, 100),
    };
    // History yields space to user-authored views and documents within the project limit.
    while (
      new TextEncoder().encode(JSON.stringify(next)).length > 950000 &&
      next.history.length
    )
      next.history.pop();
    try {
      updateLocalWork(next);
    } catch (e) {
      setError(`Could not retain query history: ${e}`);
    }
  }

  function keepView(): Omit<StoredView, "id" | "name"> {
    const current = sourceRef.current!;
    const scope =
      graphScope(current, false) + ":" + (projectLayouts.explore || "force");
    let positions = {};
    try {
      positions = JSON.parse(
        localStorage.getItem("graph-layout:" + scope) || "{}",
      );
    } catch {}
    const language = queryLanguageRef.current,
      typed = definitionFor(language);
    return {
      sourceId: current.sourceId,
      publicationId: null,
      language,
      query: typed.query,
      parameters: structuredClone(typed.parameters),
      hiddenTypes,
      hiddenIds,
      propertyRules,
      appearance: { ...current.workspace.appearance, ...drafts },
      search: graphSearch,
      selectedIds,
      positions,
      layout: projectLayouts.explore || "force",
      nodeLimit: settings.nodeLimit,
    };
  }
  function restoreView(v: StoredView) {
    rememberExploration();
    setQueryDefinition(v.query, v.parameters, v.language);
    setHiddenTypes(v.hiddenTypes);
    setHiddenIds(v.hiddenIds || []);
    setPropertyRules(v.propertyRules || []);
    if (v.appearance) {
      setDrafts({});
      setSource((current) =>
        current
          ? {
              ...current,
              workspace: { ...current.workspace, appearance: v.appearance! },
            }
          : current,
      );
      if (sourceRef.current?.project)
        scheduleSave("view-appearance", "preferences", {
          appearance: v.appearance,
        });
    }
    setGraphSearch(v.search);
    setSelectedIds(v.selectedIds);
    setRestoredPositions(v.positions);
    changeLayout("explore", v.layout as Layout);
    setSettings({ ...settings, nodeLimit: v.nodeLimit });
    if (sourceRef.current?.project)
      scheduleSave("view-settings", "preferences", {
        settings: { ...settings, nodeLimit: v.nodeLimit },
      });
    setLocalPanel(null);
    setView("graph");
    if (
      v.selectedIds.some(
        (id) =>
          !graphRef.current.nodes.some((n) => n.id === id) &&
          !graphRef.current.edges.some((e) => e.id === id),
      )
    )
      setError(
        "Some saved selections are not in the loaded graph. Run the saved query explicitly to retrieve them.",
      );
  }
  function changeLayout(view: "schema" | "explore", layout: Layout) {
    const layouts = { ...projectLayouts, [view]: layout };
    setProjectLayouts(layouts);
    if (sourceRef.current?.project)
      scheduleSave("layouts", "preferences", { layouts });
  }
  /** Graph work and the schema views share one rule: a validated mapping. */
  function validated(value: Source | null) {
    return !!value && reviewStatus?.validated === true;
  }
  async function sample() {
    if (sourceRef.current && !validated(sourceRef.current)) {
      setMappingDialog(true);
      return;
    }
    const ticket = generation.current;
    setBusy("Loading graph");
    setError("");
    try {
      const value = await request<Graph>("sample", {
        seed: Math.floor(Math.random() * 1_000_000),
      });
      if (ticket !== generation.current) return;
      rememberExploration();
      setGraph(value);
      setExpansions({});
      setRoute(undefined);
      setExpandedGroups([]);
      autoExplore.current = false;
      setResult(null);
      setExpandedGraph(false);
      setView("graph");
      setSelection(null);
    } catch (e) {
      setError(String(e));
    } finally {
      if (ticket === generation.current) setBusy("");
    }
  }
  async function run(
    definition?: CompiledExpansion & {
      savedQueryId?: string;
      contextEntityId?: string;
    },
  ) {
    if (running || busy || reviewRequestId || !sourceRef.current?.mapping)
      return;
    if (!validated(sourceRef.current)) {
      setMappingDialog(true);
      return;
    }
    autoExplore.current = false;
    const ticket = generation.current,
      id = crypto.randomUUID(),
      lang = definition?.language ?? queryLanguageRef.current,
      typed = definitionFor(lang),
      executed = {
        language: lang,
        query: definition?.query ?? typed.query,
        parameters: structuredClone(definition?.parameters ?? typed.parameters),
      };
    setRunning(id);
    setError("");
    setQueryMark(null);
    try {
      await flushSaves();
      const value = await request<QueryResult>("query", {
        language: executed.language,
        query: executed.query,
        parameters: executed.parameters,
        requestId: id,
        savedQueryId: definition?.savedQueryId,
        contextEntityId: definition?.contextEntityId,
      });
      if (ticket !== generation.current) return;
      setExpansions({});
      setRoute(undefined);
      setExpandedGroups([]);
      recordQuery("complete", executed as CompiledExpansion, {
        elapsedMs: value.elapsedMs,
        totalRows: value.totalRows,
      });
      setLastResultLanguage(executed.language);
      setResult(value);
      rememberExploration();
      setGraph(value.graph);
      setExpandedGraph(false);
      setPage(0);
      setView(value.graph.nodes.length ? "graph" : "table");
      setSelection(null);
    } catch (e) {
      if (ticket === generation.current) {
        const { kind, line, column, message } = e as RpcError;
        setError(shownError(e));
        if (kind === "syntax" && line && column)
          setQueryMark({ query: executed.query, line, column, message });
        recordQuery(
          /cancel/i.test(String(e)) ? "cancelled" : "failed",
          executed as CompiledExpansion,
          { error: String(e) },
        );
      }
    } finally {
      if (ticket === generation.current) setRunning(null);
    }
  }
  /** Adds one node, read from the source, to the graph and selects it there. */
  async function showInGraph(entity: Entity) {
    const ticket = generation.current;
    setBusy("Opening record in graph");
    try {
      const full = await request<Entity>("inspect", { id: entity.id });
      // A dataset switched meanwhile must not gain this entity.
      if (ticket !== generation.current) return;
      rememberExploration();
      const next = mergeGraph(
        graphRef.current,
        { nodes: [full], edges: [], truncated: false },
        settings.nodeLimit,
        true,
      );
      setGraph(next);
      graphRef.current = next;
      setHiddenTypes((v) => v.filter((t) => t !== full.label));
      // Land on the record and its first-degree neighbours; Show all brings back the rest.
      await expandNode(full, "neighbourhood");
      if (ticket === generation.current) {
        setSelectedIds([full.id]);
        setSelection({ kind: "entity", entity: full });
        setInspector(true);
        setView("graph");
      }
    } catch (e) {
      if (ticket === generation.current) setError(String(e));
    } finally {
      if (ticket === generation.current) setBusy("");
    }
  }
  async function selectEntity(entity: Entity) {
    setSelection({ kind: "entity", entity });
    setInspector(true);
    const ticket = generation.current;
    try {
      const value = await request<Entity>("inspect", { id: entity.id });
      if (ticket === generation.current)
        setSelection((current) =>
          current?.kind === "entity" && current.entity.id === value.id
            ? {
                kind: "entity",
                entity: value,
              }
            : current,
        );
    } catch (e) {
      setError(String(e));
    }
  }
  /** False when the page read failed, so Records can restore the query its rows belong to. */
  async function changePage(next: number, records?: RecordsQuery) {
    if (!result) return false;
    const ticket = generation.current,
      read = ++pageRead.current;
    try {
      const value = await request<
        Pick<QueryResult, "rows" | "matchedRows" | "rowNumbers">
      >("page", { requestId: result.requestId, offset: next * 100, records });
      const current = resultRef.current;
      if (
        ticket !== generation.current ||
        read !== pageRead.current ||
        current?.requestId !== result.requestId
      )
        return true;
      setResult({ ...current, ...value, records });
      setSelection((current) => (current?.kind === "row" ? null : current));
      setPage(next);
      return true;
    } catch (e) {
      setError(String(e));
      return false;
    }
  }
  function changeStyle(label: string, style: Appearance) {
    setDrafts((current) => ({ ...current, [label]: style }));
    scheduleSave(`appearance:${label}`, "appearance", {
      label,
      appearance: style,
    });
  }
  async function resetStyle(label: string) {
    const current = sourceRef.current;
    if (!current) return;
    try {
      await flushSaves();
      const workspace = await request<Workspace>("appearance", {
        label,
        appearance: null,
        revision: sourceRef.current!.workspace.revision,
      });
      sourceRef.current = { ...sourceRef.current!, workspace };
      setSource(sourceRef.current);
      setDrafts((old) => {
        const next = { ...old };
        delete next[label];
        return next;
      });
      setSaveStatus("Saved");
    } catch (e) {
      setError(String(e));
    }
  }
  const selectedId = selection?.kind === "entity" ? selection.entity.id : null;
  const embeddingCount = useMemo(
    () => (source ? embeddingColumns(source).length : 0),
    [source],
  );
  const embeddingTables = useMemo(
    () => new Set(source ? embeddingColumns(source).map((c) => c.table) : []),
    [source],
  );
  function showInEmbeddings(entity: Entity) {
    if (!source?.mapping || !entity.table || !embeddingTables.has(entity.table))
      return;
    const nodeMap = source.mapping.nodes.find((n) => n.table === entity.table);
    if (!nodeMap) return;
    setEmbeddingFocus({
      table: entity.table,
      name: entityName(entity, source),
      label: entity.label,
      condition: {
        field: nodeMap.key,
        operator: "equals",
        value: String(entity.key),
      },
    });
    setSelection(null);
    setView("embeddings");
  }
  const selectedTable =
    selection?.kind === "entity"
      ? selection.entity.table
      : selection?.kind === "table"
        ? selection.table.name
        : selection?.kind === "type"
          ? source?.mapping?.nodes.find(
              (node) => node.label === selection.label,
            )?.table
          : selection?.kind === "relationship"
            ? source?.mapping?.edges.find(
                (edge) => edge.label === selection.label,
              )?.table
            : undefined;
  const demo =
    sources?.sources.find(
      (s) =>
        s.name.includes("interaction-demo") ||
        s.name.startsWith("Interaction demo"),
    ) || sources?.sources.find((s) => s.name === "demo");
  const researchDemo = sources?.sources.find((s) => s.name === "demo");
  const sourceTables = source ? (source.publishedTables ?? source.tables) : [];
  /** A table's role in the mapping: the node or relationship type it holds, or unmapped. */
  const tableRole = (name: string) => {
    const node = source?.mapping?.nodes.find((n) => n.table === name);
    if (node)
      return { group: "Nodes", kind: "type" as const, label: node.label };
    const edge = source?.mapping?.edges.find((e) => e.table === name);
    if (edge)
      return {
        group: "Relationships",
        kind: "relationship" as const,
        label: edge.label,
      };
    return { group: "Unmapped", kind: null, label: null };
  };
  const caseSorted = caseSort ? sortByCase(sourceTables) : sourceTables;
  // With a mapping, the list is grouped by role; within a group it keeps the chosen sort.
  const sortedTables = source?.mapping
    ? ["Nodes", "Relationships", "Unmapped"].flatMap((group) =>
        caseSorted.filter((t) => tableRole(t.name).group === group),
      )
    : caseSorted;
  // Folded, the list still shows the selected table so its highlight is not lost.
  const sidebarTables = tablesOpen
    ? sortedTables
    : sortedTables.filter((t, i) => i < 3 || t.name === selectedTable);
  const expansionStart =
    selection?.kind === "entity"
      ? {
          kind: selection.entity.source
            ? ("relationship" as const)
            : ("node" as const),
          label: selection.entity.label,
          entityId: selection.entity.id,
          name: source ? entityName(selection.entity, source) : undefined,
        }
      : selection?.kind === "type" || selection?.kind === "relationship"
        ? {
            kind:
              selection.kind === "type"
                ? ("node" as const)
                : ("relationship" as const),
            label: selection.label,
          }
        : undefined;
  const saveSettings = async (next: Settings) => {
    await flushSaves();
    if (sourceRef.current?.project) {
      scheduleSave("settings", "preferences", { settings: next });
      await flushSaves();
      setSettings(next);
      return next;
    }
    const saved = await provider.rpc<Settings>({
      op: "settings",
      settings: next,
    });
    setSettings(saved);
    defaultSettings.current = saved;
    return saved;
  };
  function chooseTheme(theme: "light" | "dark") {
    if (settings.theme === theme) return;
    saveSettings({ ...settings, theme }).catch((e) => setError(String(e)));
  }
  const sidebarRef = useRef<HTMLElement>(null);
  const datasetLabel = source
    ? `Dataset · ${source.project?.name ?? source.name}`
    : "Open dataset";
  return (
    <div className={`app-shell${navCollapsed ? " nav-collapsed" : ""}`}>
      <div className="review-notices">
        {reviewRequestId && (
          <div className="review-notice" role="status">
            Checking graph keys and endpoints…{" "}
            <button
              onClick={() => {
                cancelledReview.current = reviewRequestId;
                setMappingDialog(false);
                void request("cancel", { requestId: reviewRequestId }).catch(
                  (e) => setError(String(e)),
                );
              }}
            >
              Cancel check
            </button>
          </div>
        )}
        {!!reviewStatus?.newTables.length && (
          <div className="review-notice" role="status">
            New tables found · {reviewStatus.newTables.length}
            <button onClick={() => setMappingDialog(true)}>
              Review mappings
            </button>
          </div>
        )}
        {!!source?.workspace.review?.warnings?.length && (
          <div className="review-notice" role="status">
            Some relationships have missing endpoints; the graph shows the valid
            portion.
            <button onClick={() => setMappingDialog(true)}>Edit mapping</button>
          </div>
        )}
      </div>
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark">
            <FontAwesomeIcon icon={faCircleNodes} />
          </div>
          <strong>DataProbe</strong>
        </div>
        <div className="source-crumb">
          <span className="divider">/</span>
          <FontAwesomeIcon icon={faDatabaseIcon} />
          <span>
            {source?.project?.name ?? source?.name ?? "No dataset open"}
          </span>
          {source && <span className="read-only">Read only</span>}
        </div>
        <div className="theme-segmented" role="group" aria-label="Color theme">
          <button
            type="button"
            className={`query-tab ${settings.theme === "light" ? "active" : ""}`}
            aria-pressed={settings.theme === "light"}
            disabled={!settingsReady}
            onClick={() => chooseTheme("light")}
          >
            <FontAwesomeIcon icon={faSun} /> Light
          </button>
          <button
            type="button"
            className={`query-tab ${settings.theme === "dark" ? "active" : ""}`}
            aria-pressed={settings.theme === "dark"}
            disabled={!settingsReady}
            onClick={() => chooseTheme("dark")}
          >
            <FontAwesomeIcon icon={faMoon} /> Dark
          </button>
        </div>
      </header>
      <aside
        ref={sidebarRef}
        className="sidebar"
        id="workspace-navigation"
        aria-label="Navigation"
      >
        <NavTooltip container={sidebarRef} enabled={navCollapsed} />
        <details className="local-tool-menu dataset-menu" data-popup>
          <summary
            className="nav-item project-button"
            aria-label={datasetLabel}
            title={navCollapsed ? undefined : datasetLabel}
          >
            <FontAwesomeIcon icon={faDatabaseIcon} />
            <strong>
              {source ? (source.project?.name ?? source.name) : "Open dataset"}
            </strong>
          </summary>
          <div
            onClick={(event) =>
              event.currentTarget.closest("details")?.removeAttribute("open")
            }
          >
            <button
              disabled={!!busy || !!running || !settingsReady}
              onClick={() => setOpenDialog(true)}
            >
              <span>
                <FontAwesomeIcon icon={faFolderOpen} /> Open dataset…
              </span>
            </button>
            {recent
              .filter(
                (r) =>
                  !source ||
                  (r.project ?? r.path) !== (source.project?.id ?? source.path),
              )
              .map((r) => (
                <button
                  key={r.project ?? r.path}
                  disabled={!!busy || !!running || !settingsReady}
                  onClick={() => openRecent(r)}
                >
                  <span>{r.name}</span>
                  <span className="tool-description">
                    {r.project ? "Recent project" : "Recent dataset"}
                  </span>
                </button>
              ))}
            {source && (
              <button disabled={!!busy || !!running} onClick={closeSource}>
                <span>
                  <FontAwesomeIcon icon={faXmark} /> Close dataset
                </span>
              </button>
            )}
          </div>
        </details>
        {source?.project && (
          <div className="project-status" role="status">
            {saveStatus || "Saved automatically"}
            {saveStatus.startsWith("Unsaved") && (
              <>
                <button
                  disabled={!!busy}
                  onClick={() => flushSaves().catch((e) => setError(String(e)))}
                >
                  Retry
                </button>
                <button
                  disabled={!!busy}
                  onClick={reloadProject}
                  title="Discard unsaved edits and reopen the saved project"
                >
                  Discard and reload
                </button>
              </>
            )}
          </div>
        )}
        <div className="sidebar-label">WORKSPACE</div>
        <nav aria-label="Workspace views">
          <button
            aria-label="Explore graph"
            className={view === "graph" ? "nav-item active" : "nav-item"}
            onClick={openExplore}
          >
            <FontAwesomeIcon icon={faCircleNodes} />
            <span className="nav-text">Explore graph</span>
          </button>
          <button
            aria-label="Schema"
            className={view === "schema" ? "nav-item active" : "nav-item"}
            onClick={() => setView("schema")}
          >
            <FontAwesomeIcon icon={faDiagramProject} />
            <span className="nav-text">Schema</span>
            {source && <span>{sourceTables.length}</span>}
          </button>
          {source && (
            <button
              aria-label="Embeddings"
              className={view === "embeddings" ? "nav-item active" : "nav-item"}
              onClick={() => {
                // The embedding focus resets on remount, so drop the entity it left in Properties.
                if (view !== "embeddings") setSelection(null);
                setView("embeddings");
              }}
            >
              <FontAwesomeIcon icon={faBraille} />
              <span className="nav-text">Embeddings</span>
              {embeddingCount > 0 && <span>{embeddingCount}</span>}
            </button>
          )}
          {source?.mapping && (
            <button
              aria-label="Query Builder"
              className="nav-item"
              disabled={!!busy || !!running}
              onClick={() => {
                // Built patterns land on the graph, so leave the results table.
                if (view === "table") setView("graph");
                setAdvancedExpandOpen(true);
              }}
            >
              <FontAwesomeIcon icon={faWandMagicSparkles} />
              <span className="nav-text">Query Builder</span>
            </button>
          )}
          {result && (
            <button
              aria-label="Query results"
              className={view === "table" ? "nav-item active" : "nav-item"}
              onClick={() => setView("table")}
            >
              <FontAwesomeIcon icon={faTable} />
              <span className="nav-text">Query results</span>
              <span>{result.totalRows}</span>
            </button>
          )}
        </nav>
        {source && (
          <>
            <div className="sidebar-section">
              <div className="sidebar-label">
                <button
                  className="section-toggle"
                  aria-expanded={tablesOpen}
                  onClick={() => setTablesOpen(!tablesOpen)}
                >
                  <FontAwesomeIcon
                    icon={tablesOpen ? faChevronDown : faChevronRight}
                  />
                  TABLES <span>{sourceTables.length}</span>
                </button>
                <button
                  className="case-sort"
                  aria-pressed={caseSort}
                  aria-label="Sort tables: lowercase first, then capitalised"
                  title="Sort lowercase names first, then capitalised, A–Z within each"
                  onClick={() => setCaseSort(!caseSort)}
                >
                  a–z · A–Z
                </button>
              </div>
              {sidebarTables.map((table, i) => {
                const role = tableRole(table.name);
                const style =
                  role.kind === "type"
                    ? typeStyle(effective!, role.label)
                    : null;
                return (
                  <Fragment key={table.name}>
                    {source.mapping &&
                      (i === 0 ||
                        tableRole(sidebarTables[i - 1].name).group !==
                          role.group) && (
                        <div className="table-group">{role.group}</div>
                      )}
                    <button
                      className={`table-nav ${selectedTable === table.name ? "selected" : ""} ${
                        caseSort &&
                        !source.mapping &&
                        i > 0 &&
                        isCapitalised(table.name) &&
                        !isCapitalised(sidebarTables[i - 1].name)
                          ? "group-start"
                          : ""
                      }`}
                      onClick={() => {
                        setSelection(
                          role.kind
                            ? { kind: role.kind, label: role.label }
                            : { kind: "table", table },
                        );
                        setInspector(true);
                      }}
                    >
                      <FontAwesomeIcon
                        icon={
                          style
                            ? iconFor(style.icon)
                            : role.kind === "relationship"
                              ? faArrowRight
                              : faTable
                        }
                        style={style ? { color: style.color } : undefined}
                      />
                      <span
                        title={
                          role.label
                            ? `${table.name} · ${role.label}`
                            : table.name
                        }
                      >
                        {table.name}
                        {role.label && <em> · {role.label}</em>}
                      </span>
                      <small>{table.rows?.toLocaleString() ?? "—"}</small>
                    </button>
                  </Fragment>
                );
              })}
              {sidebarTables.length < sortedTables.length && (
                <button
                  className="table-nav more-nav"
                  onClick={() => setTablesOpen(true)}
                >
                  … {sortedTables.length - sidebarTables.length} more
                </button>
              )}
            </div>
          </>
        )}
        <div className="sidebar-bottom" />
        <button
          className="nav-item settings-button"
          aria-label="Settings"
          disabled={!settingsReady}
          onClick={() => setSettingsOpen(true)}
        >
          <FontAwesomeIcon icon={faGear} />
          <span className="nav-text">Settings</span>
        </button>
        <button
          className="nav-item collapse-button"
          aria-label={
            navCollapsed ? "Expand navigation" : "Collapse navigation"
          }
          aria-expanded={!navCollapsed}
          aria-controls="workspace-navigation"
          onClick={() => setNavCollapsed((collapsed) => !collapsed)}
        >
          <FontAwesomeIcon
            icon={navCollapsed ? faChevronRight : faChevronLeft}
          />
          <span className="nav-text">Collapse</span>
        </button>
      </aside>
      <main className="main-workspace">
        {error && (
          <div className="error-banner" role="alert">
            <span>
              <ErrorText message={error} />
            </span>
            <button aria-label="Dismiss error" onClick={() => setError("")}>
              <FontAwesomeIcon icon={faXmark} />
            </button>
          </div>
        )}
        {source && (
          <div
            className={`workspace-heading${view === "graph" ? " toolbar-only" : ""}`}
          >
            {view !== "graph" && (
              <h1>
                {view === "schema"
                  ? "Understand your graph"
                  : view === "embeddings"
                    ? "Embeddings"
                    : (result ? lastResultLanguage : queryLanguage) === "sql"
                      ? "SQL Query Results"
                      : "Cypher Query Results"}
              </h1>
            )}
            <div className="heading-actions">
              {source?.mapping && (view === "graph" || entityTable) && (
                <input
                  className="loaded-graph-search"
                  aria-label="Find in loaded graph"
                  placeholder="Find in loaded records…"
                  value={graphSearch}
                  onChange={(e) => {
                    rememberExploration();
                    setGraphSearch(e.target.value);
                  }}
                />
              )}
              {source?.mapping &&
                (view === "graph" || entityTable) &&
                graph.nodes.length > 0 && (
                  <details className="filter-menu" data-popup>
                    <summary>
                      <FontAwesomeIcon icon={faSliders} /> Filters
                      {hiddenTypes.length + propertyRules.length > 0 && (
                        <span className="count-badge">
                          {hiddenTypes.length + propertyRules.length}
                        </span>
                      )}
                    </summary>
                    <div>
                      <strong className="menu-heading">Types</strong>
                      {[...source.mapping.nodes, ...source.mapping.edges].map(
                        (type) => (
                          <label key={type.label}>
                            <input
                              type="checkbox"
                              checked={!hiddenTypes.includes(type.label)}
                              onChange={() =>
                                setHiddenTypes((current) =>
                                  current.includes(type.label)
                                    ? current.filter(
                                        (label) => label !== type.label,
                                      )
                                    : [...current, type.label],
                                )
                              }
                            />
                            {type.label}
                          </label>
                        ),
                      )}
                      <button onClick={() => setHiddenTypes([])}>
                        Show all types
                      </button>
                      <strong className="menu-heading">
                        Property conditions
                      </strong>
                      {source.mapping.edges.some((e) => !e.key) && (
                        <p className="small muted">
                          Grouped relationships expose endpoint columns. Filter
                          individual record properties in Cypher, or choose a
                          record identity in Edit mapping.
                        </p>
                      )}
                      <input
                        aria-label="Loaded property name"
                        placeholder="Property name"
                        value={propertyField}
                        onChange={(e) => setPropertyField(e.target.value)}
                      />
                      <select
                        aria-label="Loaded property operator"
                        value={propertyOperator}
                        onChange={(e) =>
                          setPropertyOperator(
                            e.target.value as PropertyRule["operator"],
                          )
                        }
                      >
                        <option value="equals">Equals</option>
                        <option value="contains">Contains</option>
                        <option value="greater">Greater than</option>
                        <option value="less">Less than</option>
                        <option value="null">Is null</option>
                      </select>
                      <input
                        aria-label="Loaded property value"
                        value={propertyValue}
                        disabled={propertyOperator === "null"}
                        onChange={(e) => setPropertyValue(e.target.value)}
                      />
                      <button
                        disabled={!propertyField || propertyRules.length >= 10}
                        onClick={() => {
                          rememberExploration();
                          setPropertyRules([
                            ...propertyRules,
                            {
                              field: propertyField,
                              operator: propertyOperator,
                              value: propertyValue,
                            },
                          ]);
                        }}
                      >
                        Keep condition
                      </button>
                      {propertyRules.map((r, i) => (
                        <button
                          key={i}
                          onClick={() => {
                            rememberExploration();
                            setPropertyRules(
                              propertyRules.filter((_, index) => index !== i),
                            );
                          }}
                        >
                          {r.field} {r.operator} {r.value} · remove
                        </button>
                      ))}
                      <p>
                        Conditions inspect loaded entities and preserve
                        connecting relationships. They do not fetch source
                        records.
                      </p>
                    </div>
                  </details>
                )}
              {source?.mapping &&
                (view === "graph" || entityTable) &&
                (graph.nodes.length > 0 ||
                  explorePast.length > 0 ||
                  exploreFuture.length > 0) && (
                  <span className="button-group">
                    <button
                      className="icon"
                      title="Undo view"
                      aria-label="Undo view"
                      disabled={!explorePast.length || !!busy}
                      onClick={undoView}
                    >
                      <FontAwesomeIcon icon={faRotateLeft} />
                    </button>
                    <button
                      className="icon"
                      title="Redo view"
                      aria-label="Redo view"
                      disabled={!exploreFuture.length || !!busy}
                      onClick={() => {
                        const snapshot = explorationState();
                        setExplorePast((p) => [...p.slice(-9), snapshot]);
                        applyExploration(exploreFuture[0]);
                        setExploreFuture((f) => f.slice(1));
                      }}
                    >
                      <FontAwesomeIcon icon={faRotateRight} />
                    </button>
                  </span>
                )}
              {source?.mapping && (view === "graph" || view === "schema") && (
                <button
                  disabled={!!busy || !!running}
                  onClick={() => setAdvancedExpandOpen(true)}
                >
                  <FontAwesomeIcon icon={faWandMagicSparkles} /> Query Builder
                </button>
              )}
              {view === "table" && graph.nodes.length > 0 && (
                <button
                  className="back-to-graph"
                  onClick={() => setView("graph")}
                >
                  <FontAwesomeIcon icon={faCircleNodes} /> Back to graph
                </button>
              )}
              {source?.mapping && view === "schema" && validated(source) && (
                <span
                  className="button-group schema-views"
                  role="group"
                  aria-label="Schema view"
                >
                  {(["graph", "tables"] as const).map((option) => (
                    <button
                      key={option}
                      aria-pressed={schemaView === option}
                      onClick={() => {
                        setSchemaView(option);
                        try {
                          localStorage.setItem("dataprobe:schema-view", option);
                        } catch {
                          /* The choice is a convenience without storage. */
                        }
                      }}
                    >
                      <FontAwesomeIcon
                        icon={option === "graph" ? faCircleNodes : faTable}
                      />{" "}
                      {option === "graph" ? "Graph" : "Tables"}
                    </button>
                  ))}
                </span>
              )}
              {source && view === "schema" && (
                <>
                  {!!reviewStatus?.newTables.length && (
                    <span role="status">
                      New tables found · {reviewStatus.newTables.length}
                    </span>
                  )}
                  <button
                    disabled={!!busy || !!running}
                    onClick={() =>
                      source.project
                        ? void projectAction("project-open", {
                            id: source.project.id,
                          })
                        : void openSource(source.path)
                    }
                  >
                    Refresh source
                  </button>
                </>
              )}
              {source && view === "schema" && (
                <button
                  title="Edit graph mapping"
                  onClick={() => setMappingDialog(true)}
                >
                  <FontAwesomeIcon icon={faSliders} />{" "}
                  {reviewStatus?.newTables.length
                    ? "Review new tables"
                    : "Edit mapping"}
                </button>
              )}
              {selectedIds.length > 0 && view === "graph" && (
                <button
                  onClick={() => {
                    rememberExploration();
                    setHiddenIds((current) => [
                      ...new Set([...current, ...selectedIds]),
                    ]);
                    setSelectedIds([]);
                  }}
                >
                  Hide selected · {selectedIds.length}
                </button>
              )}
              {hiddenIds.length > 0 && view === "graph" && (
                <button
                  onClick={() => {
                    rememberExploration();
                    setHiddenIds([]);
                  }}
                >
                  Restore hidden records
                </button>
              )}
              {source?.mapping && view === "graph" && (
                <button
                  disabled={!graph.nodes.length || !!busy || !!running}
                  title="Clear the displayed graph. Undo view restores it."
                  onClick={clearStage}
                >
                  <FontAwesomeIcon icon={faEraser} /> Clear stage
                </button>
              )}
              {source?.mapping && view === "graph" && (
                <button disabled={!!busy || !!running} onClick={sample}>
                  <FontAwesomeIcon icon={faShuffle} />
                  {graph.nodes.length ? "Re-sample" : "Open graph"}
                </button>
              )}
              {view === "graph" && source?.mapping && (
                <button
                  className="back-to-graph table-view-button"
                  onClick={() => setView("table")}
                >
                  <FontAwesomeIcon icon={faTable} /> Table View
                </button>
              )}
              {source && (
                <details className="local-tool-menu" data-popup>
                  <summary>Tools</summary>
                  <div>
                    {[
                      [
                        "visual",
                        "Grouping & virtual properties",
                        "Group loaded nodes; add computed values",
                      ],
                      [
                        "readiness",
                        "Check data access",
                        "Pinned table versions, row counts and fields",
                      ],
                      [
                        "queries",
                        "Query sessions",
                        "Named editor tabs and recent query history",
                      ],
                      [
                        "views",
                        "Saved explorations",
                        "Save and restore a view of the graph",
                      ],
                      [
                        "sheets",
                        "Output documents",
                        "Build a report from saved queries",
                      ],
                    ].map(([mode, label, description]) => (
                      <button
                        key={mode}
                        aria-label={label}
                        onClick={async (event) => {
                          event.currentTarget
                            .closest("details")
                            ?.removeAttribute("open");
                          try {
                            await flushSaves();
                            setError(""); // a stale page error must not reappear inside the tool dialog
                            setLocalPanel(mode);
                          } catch (e) {
                            setError(String(e));
                          }
                        }}
                      >
                        <span className="tool-label">{label}</span>
                        <small className="tool-description">
                          {description}
                        </small>
                      </button>
                    ))}
                  </div>
                </details>
              )}
              {selection && !inspector && (
                <button
                  onClick={() => setInspector(true)}
                  aria-label="Show inspector"
                >
                  <FontAwesomeIcon icon={faCircleInfo} />
                </button>
              )}
            </div>
          </div>
        )}
        <div className="workspace-body">
          <div className="primary-pane">
            {!source ? (
              <div className="empty-state">
                <div className="empty-symbol">
                  <FontAwesomeIcon icon={faCircleNodes} />
                </div>
                <span className="eyebrow">FOLLOW THE CONNECTIONS</span>
                <h2>A clearer view of your connected data.</h2>
                <p>
                  Open a Lance dataset to explore its structure,
                  <br />
                  query its connections, and inspect the details.
                </p>
                <div className="empty-actions">
                  <button
                    className="primary"
                    onClick={() => setOpenDialog(true)}
                  >
                    <FontAwesomeIcon icon={faFolderOpen} /> Open dataset…
                  </button>
                  {demo && (
                    <button onClick={() => openSource(demo.path)}>
                      Explore demo <FontAwesomeIcon icon={faArrowRight} />
                    </button>
                  )}
                </div>
                <div className="empty-note">
                  {demo
                    ? "Demo uses synthetic data in real Lance tables."
                    : "Local Lance datasets · Read-only exploration"}
                </div>
              </div>
            ) : view === "embeddings" ? (
              <EmbeddingView
                key={source.sessionId}
                source={source}
                theme={settings.theme}
                rpc={request}
                onProperties={selectEntity}
                onShowInGraph={showInGraph}
                onOpenDemo={
                  researchDemo && (() => void openSource(researchDemo.path))
                }
                focusRequest={embeddingFocus}
                onFocusRequestHandled={() => setEmbeddingFocus(undefined)}
              />
            ) : view === "schema" ? (
              <Schema
                source={effective!}
                theme={settings.theme}
                nodeDistance={settings.nodeDistance}
                layout={
                  source.project
                    ? (projectLayouts.schema ?? "force")
                    : undefined
                }
                onLayoutChange={(layout) => changeLayout("schema", layout)}
                selected={selection}
                onSelect={(entity) => {
                  setSelection(
                    entity.source
                      ? { kind: "relationship", label: entity.label }
                      : { kind: "type", label: entity.label },
                  );
                  setInspector(true);
                }}
                onMapping={() => setMappingDialog(true)}
                display={schemaView}
                gate={
                  validated(source)
                    ? "ready"
                    : (!reviewStatus || reviewRequestId) && !error
                      ? "checking"
                      : "stale"
                }
              />
            ) : view === "table" ? (
              <ResultsTable
                source={effective!}
                result={result}
                graph={visibleGraph}
                loaded={graph}
                tab={resultsTab}
                onTab={setResultsTab}
                rules={propertyRules}
                search={graphSearch}
                onAddRule={(rule) => {
                  if (propertyRules.length >= 10) return;
                  rememberExploration();
                  setPropertyRules([...propertyRules, rule]);
                }}
                page={page}
                onPage={changePage}
                onSelect={selectEntity}
                selectedRow={
                  selection?.kind === "row" ? selection.number : null
                }
                onInspectRow={(row, number, fields) => {
                  setSelection({ kind: "row", row, number, fields });
                  setInspector(true);
                }}
              />
            ) : source.mapping ? (
              <>
                <GraphCanvas
                  key={`${source.project?.id ?? ""}:${source.sourceId}`}
                  graph={visibleGraph}
                  source={effective!}
                  selected={selectedId}
                  onSelect={selectEntity}
                  selectedIds={selectedIds}
                  onMultiSelect={(ids) => {
                    setSelectedIds(ids);
                    if (!ids.includes(selectedId || "")) setSelection(null);
                  }}
                  onContextSelect={(entity) =>
                    setSelection(entity ? { kind: "entity", entity } : null)
                  }
                  onClear={() => {
                    setSelectedIds([]);
                    setSelection(null);
                    setExpandedGroups([]);
                    setRoute(undefined);
                  }}
                  onFindPath={(ids) => {
                    const [a, b] = ids.map((id) =>
                      visibleGraph.nodes.find((n) => n.id === id),
                    );
                    if (a && b) setPathEnds([a, b]);
                  }}
                  route={shownRoute?.ids}
                  onExpand={(entity, reveal) =>
                    void expandNode(entity, reveal ? "reveal" : undefined)
                  }
                  expandedNodes={Object.keys(expansions)}
                  onHide={(ids) => {
                    rememberExploration();
                    setHiddenIds((v) => [...new Set([...v, ...ids])]);
                    setSelectedIds([]);
                    setSelection(null);
                  }}
                  onNeighbourhood={(entity) => {
                    void expandNode(entity, "neighbourhood");
                    // The ring can keep a multi-selection; most of it is about to be hidden.
                    setSelectedIds([]);
                  }}
                  onShowInEmbeddings={
                    embeddingCount > 0 ? showInEmbeddings : undefined
                  }
                  embeddingTables={embeddingTables}
                  onKeepOnly={(ids) => {
                    rememberExploration();
                    const keep = new Set(ids),
                      // The whole loaded graph, so records past the node limit cannot fill the freed slots.
                      others = graph.nodes
                        .filter((n) => !keep.has(n.id) && !hiddenSet.has(n.id))
                        .map((n) => n.id);
                    // Carry an earlier focus forward so Show all restores both.
                    const hidden = [
                      ...new Set([...(activeFocus?.hidden || []), ...others]),
                    ];
                    setHiddenIds((v) => [...new Set([...v, ...others])]);
                    setFocus(
                      hidden.length
                        ? {
                            name: `${ids.filter((id) => visibleGraph.nodes.some((n) => n.id === id)).length} selected nodes`,
                            hidden,
                            selection: true,
                          }
                        : undefined,
                    );
                  }}
                  onExpandAll={(entities) => void expandAll(entities)}
                  onGroup={(ids) => {
                    rememberExploration();
                    const id = `selection-${crypto.randomUUID()}`;
                    setSelectionGroups((v) =>
                      addSelectionGroup(v, visibleGraph.nodes, ids, id),
                    );
                    setSelectedIds([]);
                    setSelection(null);
                  }}
                  notice={
                    activeFocus ? (
                      <>
                        {activeFocus.selection
                          ? "Showing only "
                          : "Neighbourhood of "}
                        <strong>{activeFocus.name}</strong>
                        <span>·</span>
                        <button
                          onClick={() => {
                            rememberExploration();
                            const shown = new Set(activeFocus.hidden);
                            setHiddenIds((v) =>
                              v.filter((id) => !shown.has(id)),
                            );
                          }}
                        >
                          Show all
                        </button>
                      </>
                    ) : (
                      shownRoute && (
                        <>
                          Path between <strong>{shownRoute.names}</strong>
                          <span>·</span>
                          {routeFiltered && (
                            <>
                              Part of the route is hidden by filters
                              <span>·</span>
                            </>
                          )}
                          <button onClick={() => setRoute(undefined)}>
                            Clear path
                          </button>
                        </>
                      )
                    )
                  }
                  onUndo={undoView}
                  canUndo={!!explorePast.length}
                  groups={groupRules}
                  expandedGroups={expandedGroups}
                  onToggleGroup={(id) => {
                    rememberExploration();
                    setExpandedGroups((v) =>
                      v.includes(id) ? v.filter((x) => x !== id) : [...v, id],
                    );
                  }}
                  onSavedQuery={runSavedQuery}
                  savedQueries={savedQueriesDraft}
                  restoredPositions={restoredPositions}
                  onPositionsChange={(positions) => {
                    rememberExploration();
                    setRestoredPositions(positions);
                  }}
                  theme={settings.theme}
                  nodeDistance={settings.nodeDistance}
                  savedLayout={
                    source?.project
                      ? (projectLayouts.explore ?? "force")
                      : undefined
                  }
                  onLayoutChange={(layout) => changeLayout("explore", layout)}
                  mapFile={mapFile}
                  readMapRange={provider.readMapRange}
                />
                <div className="graph-context">
                  <span className="live-dot" />
                  {expandNote?.graph === graph
                    ? expandNote.text
                    : expandedGraph
                      ? "Expanded graph"
                      : result
                        ? lastResultLanguage === "sql"
                          ? "SQL result"
                          : "Cypher result"
                        : "Graph sample"}
                  <span>·</span>
                  {visibleGraph.nodes.length} nodes<span>·</span>
                  {visibleGraph.edges.length} relationships
                  {visibleGraph.truncated && (
                    <span className="warning">Partial graph</span>
                  )}
                </div>
              </>
            ) : (
              <div className="empty-state compact">
                <div className="empty-symbol">
                  <FontAwesomeIcon
                    icon={source.mapping ? faCircleNodes : faDiagramProject}
                  />
                </div>
                <h2>
                  {source.mapping
                    ? "Your graph is ready to explore."
                    : "Schema available. Graph mapping needed."}
                </h2>
                <p>
                  {source.diagnostic ??
                    (source.mapping
                      ? "Start with a small connected sample, then use Cypher to focus your exploration."
                      : "Browse the tables and their property types, or load an explicit graph mapping.")}
                </p>
                <div className="empty-actions">
                  {source.mapping ? (
                    <button
                      className="primary"
                      disabled={!!busy}
                      onClick={sample}
                    >
                      Explore sample <FontAwesomeIcon icon={faArrowRight} />
                    </button>
                  ) : (
                    <>
                      <button
                        className="primary"
                        onClick={() => setView("schema")}
                      >
                        View schema
                      </button>
                      <button onClick={() => setMappingDialog(true)}>
                        Load mapping
                      </button>
                    </>
                  )}
                </div>
              </div>
            )}
            {busy && (
              <div className="loading-overlay" role="status">
                <span className="spinner" />
                {busy}…
                {expandAllCancel && (
                  <button onClick={expandAllCancel}>Cancel</button>
                )}
              </div>
            )}
          </div>
          {selection && inspector && effective && (
            <aside className="inspector" aria-label="Inspector">
              <div className="inspector-top">
                <span>
                  {selection.kind === "row"
                    ? "ROW DETAILS"
                    : selection.kind === "entity"
                      ? "PROPERTIES"
                      : selection.kind === "relationship"
                        ? "RELATIONSHIP TYPE"
                        : selection.kind === "type"
                          ? "TYPE DETAILS"
                          : "TABLE SCHEMA"}
                </span>
                <button
                  aria-label="Close inspector"
                  onClick={() => setInspector(false)}
                >
                  <FontAwesomeIcon icon={faXmark} />
                </button>
              </div>
              {selection.kind === "row" ? (
                <>
                  <h2>Row {selection.number}</h2>
                  <p className="small muted">
                    All returned fields · nested values shown inline
                  </p>
                  <div className="property-list">
                    {selection.fields.map((field) => (
                      <div className="property" key={field.name}>
                        <div className="property-key">
                          <strong>{field.name}</strong>
                          <code>{field.dataType}</code>
                          <Copy value={selection.row[field.name] ?? null} />
                        </div>
                        <ValueView value={selection.row[field.name] ?? null} />
                      </div>
                    ))}
                  </div>
                </>
              ) : selection.kind === "entity" ? (
                <EntityInspector
                  source={effective}
                  entity={selection.entity}
                  virtualValues={visualValues[selection.entity.id]}
                  rpc={request}
                />
              ) : selection.kind === "table" ? (
                <>
                  <h2>{selection.table.name}</h2>
                  <p className="muted">
                    Version {selection.table.version} ·{" "}
                    {selection.table.rows ?? "Unknown"} rows
                  </p>
                  <Fields fields={selection.table.fields} />
                </>
              ) : selection.kind === "relationship" ? (
                <RelationshipInspector
                  source={effective}
                  label={selection.label}
                />
              ) : (
                <TypeInspector
                  source={effective}
                  label={selection.label}
                  onChange={(style) => changeStyle(selection.label, style)}
                  onReset={() => resetStyle(selection.label)}
                  saveStatus={saveStatus}
                />
              )}
              {selection?.kind === "entity" &&
                !selection.entity.source &&
                source?.mapping && (
                  <section className="node-queries" aria-label="Saved queries">
                    <h3>Saved queries</h3>
                    {nodeQueries.length ? (
                      <ul>
                        {nodeQueries.map((q) => (
                          <li key={q.id}>
                            <span>{q.name}</span>
                            <button
                              disabled={!!running || !!busy}
                              aria-label={`Run ${q.name}`}
                              onClick={() => runSavedQuery(q, selection.entity)}
                            >
                              <FontAwesomeIcon icon={faPlay} /> Run
                            </button>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <>
                        <p className="muted">
                          No saved queries for {selection.entity.label}.
                        </p>
                        <button
                          onClick={() => {
                            const label = selection.entity.label,
                              node = source.mapping!.nodes.find(
                                (n) => n.label === label,
                              );
                            setCreateQuery({
                              query: node ? nodeQueryDraft(node) : "",
                              parameters: {},
                              nodeType: label,
                            });
                            setSavedQueriesOpen(true);
                          }}
                        >
                          <FontAwesomeIcon icon={faPlus} /> Save a query for{" "}
                          {selection.entity.label}
                        </button>
                      </>
                    )}
                  </section>
                )}
              {selection?.kind === "entity" &&
                !selection.entity.source &&
                source?.mapping && (
                  <NeighborRead
                    key={selection.entity.id}
                    source={source}
                    entity={selection.entity}
                    compile={(pattern) =>
                      request<CompiledExpansion>("expansion-compile", {
                        pattern,
                      })
                    }
                    preview={previewExpansion}
                    onAdd={addExpandedGraph}
                  />
                )}
              {expansionStart && source?.mapping && (
                <button
                  className="inspector-expand"
                  onClick={() => setAdvancedExpandOpen(true)}
                >
                  <FontAwesomeIcon icon={faWandMagicSparkles} /> Query Builder
                </button>
              )}
            </aside>
          )}
        </div>
        {source?.mapping && view !== "embeddings" && (
          <section
            className={`query-dock ${queryOpen ? "" : "collapsed"} ${editorFullscreen ? "editor-fullscreen" : ""}`}
            style={queryOpen ? { height: queryHeight } : undefined}
            aria-label={
              queryLanguage === "sql" ? "SQL workspace" : "Cypher workspace"
            }
          >
            <div
              className="resize-handle"
              role="separator"
              aria-label={
                queryLanguage === "sql"
                  ? "Resize SQL editor"
                  : "Resize Cypher editor"
              }
              aria-orientation="horizontal"
              aria-valuenow={queryHeight}
              aria-valuemin={110}
              aria-valuemax={maxQueryHeight}
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === "ArrowUp")
                  setQueryHeight(Math.min(maxQueryHeight, queryHeight + 20));
                if (e.key === "ArrowDown")
                  setQueryHeight(Math.max(110, queryHeight - 20));
              }}
              onPointerDown={(e) => {
                const startY = e.clientY,
                  start = queryHeight;
                const move = (event: PointerEvent) =>
                  setQueryHeight(
                    Math.max(
                      110,
                      Math.min(maxQueryHeight, start + startY - event.clientY),
                    ),
                  );
                const end = () => {
                  window.removeEventListener("pointermove", move);
                  window.removeEventListener("pointerup", end);
                };
                window.addEventListener("pointermove", move);
                window.addEventListener("pointerup", end);
              }}
            />
            <div className="query-toolbar">
              <div
                className="query-language-tabs"
                role="tablist"
                aria-label="Query language"
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={queryLanguage === "cypher"}
                  className={`query-tab ${queryLanguage === "cypher" ? "active" : ""}`}
                  onClick={() => switchQueryLanguage("cypher")}
                  title={
                    queryLanguage === "cypher" && queryOpen
                      ? "Hide Cypher editor"
                      : "Switch to Cypher editor"
                  }
                >
                  <FontAwesomeIcon icon={faCode} /> Cypher
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={queryLanguage === "sql"}
                  className={`query-tab ${queryLanguage === "sql" ? "active" : ""}`}
                  onClick={() => switchQueryLanguage("sql")}
                  title={
                    queryLanguage === "sql" && queryOpen
                      ? "Hide SQL editor"
                      : "Switch to SQL editor"
                  }
                >
                  <FontAwesomeIcon icon={faTable} /> SQL
                </button>
              </div>
              <button
                type="button"
                className="query-collapse"
                onClick={() => setQueryOpen(!queryOpen)}
                aria-expanded={queryOpen}
                aria-label={
                  queryOpen ? "Hide query editor" : "Show query editor"
                }
                title={queryOpen ? "Hide query editor" : "Show query editor"}
              >
                <FontAwesomeIcon
                  icon={queryOpen ? faChevronDown : faChevronRight}
                />
              </button>
              {localWork.tabs.length > 0 && (
                <select
                  aria-label="Active query tab"
                  value={localWork.activeTab || ""}
                  onChange={(e) => {
                    const t = localWork.tabs.find(
                      (t) => t.id === e.target.value,
                    );
                    if (t) {
                      setQueryDefinition(t.query, t.parameters, t.language);
                      updateLocalWork({
                        ...localWorkRef.current,
                        activeTab: t.id,
                      });
                    }
                  }}
                >
                  <option value="">Untitled query</option>
                  {localWork.tabs.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name}
                    </option>
                  ))}
                </select>
              )}
              <button onClick={formatCurrentQuery}>
                <FontAwesomeIcon icon={formatNote ? faCheck : faIndent} />{" "}
                Format query
              </button>
              <span className="sr-only" role="status">
                {formatNote}
              </span>
              <span className="query-hint">
                {running ? (
                  <Elapsed key={running} />
                ) : result ? (
                  `${result.totalRows.toLocaleString()} rows · ${result.elapsedMs} ms${result.truncated ? " · truncated" : ""}`
                ) : (
                  "Read-only · runs until finished or cancelled"
                )}
              </span>
              {queryLanguage === "sql" ? (
                <InfoTip label="About SQL in DataProbe">
                  <strong>SQL in DataProbe</strong>
                  <p>
                    Queries are read-only and run on the same lance-csr engine
                    snapshot as Cypher, using DataFusion and the in-memory CSR
                    index. Results keep at most 5,000 rows, shown 100 at a time.
                  </p>
                  <p>
                    Query Lance table names or mapped graph labels directly with
                    standard SQL, or match graph patterns inside{" "}
                    <code>GRAPH_TABLE (MATCH ... COLUMNS (...))</code>.
                  </p>
                </InfoTip>
              ) : (
                <InfoTip label="About Cypher in DataProbe">
                  <strong>Cypher in DataProbe</strong>
                  <p>
                    Queries are read-only and run until they finish or you
                    cancel them. Very large queries can use a lot of memory, so
                    cancel any that run long. Results keep at most 5,000 rows,
                    shown 100 at a time.
                  </p>
                  <p>
                    Labels, relationship types and properties come from the
                    dataset's graph mapping (Schema → Mapping).
                  </p>
                  <p>
                    DataProbe runs Cypher with lance-csr. See the{" "}
                    <a
                      href="https://lance-csr.hdclabs.ai/"
                      target="_blank"
                      rel="noreferrer"
                    >
                      lance-csr Cypher guide
                    </a>{" "}
                    (lance-csr.hdclabs.ai) for supported clauses.
                  </p>
                </InfoTip>
              )}
              <button
                className="query-secondary"
                onClick={() => setSavedQueriesOpen(true)}
              >
                <FontAwesomeIcon icon={faFloppyDisk} /> Saved queries
              </button>
              {Object.keys(activeParameters).length > 0 && (
                <details className="query-bindings" data-popup>
                  <summary>
                    Parameters · {Object.keys(activeParameters).length}
                  </summary>
                  <div>
                    {Object.entries(activeParameters).map(
                      ([name, parameter]) => (
                        <label key={name}>
                          <span>
                            ${name} · {parameter.type}
                          </span>
                          <ParameterValueInput
                            label={`${name} binding`}
                            parameter={parameter}
                            onChange={(value) => {
                              const lang = queryLanguageRef.current,
                                typed = definitionFor(lang);
                              setQueryDefinition(
                                typed.query,
                                {
                                  ...typed.parameters,
                                  [name]: { ...parameter, value },
                                },
                                lang,
                              );
                            }}
                          />
                        </label>
                      ),
                    )}
                  </div>
                </details>
              )}
              <kbd>{isMac ? "⌘ ↵" : "Ctrl ↵"}</kbd>
              {running ? (
                <>
                  {/* The elapsed time hides on narrow windows; the spinner always shows. */}
                  <span className="spinner small" aria-hidden="true" />
                  <button
                    className="run-button stop"
                    onClick={() =>
                      request("cancel", { requestId: running }).catch((e) =>
                        setError(String(e)),
                      )
                    }
                  >
                    <FontAwesomeIcon icon={faStop} /> Cancel
                  </button>
                </>
              ) : (
                <button
                  className="run-button"
                  disabled={!!busy || !activeQuery.trim()}
                  onClick={() => void run()}
                >
                  <FontAwesomeIcon icon={faPlay} /> Run query
                </button>
              )}
            </div>
            {queryOpen && (
              <QueryEditor
                value={activeQuery}
                language={queryLanguage}
                mark={queryMark}
                onChange={changeQuery}
                onRun={() => void run()}
                onSave={() => {
                  setCreateQuery({
                    language: queryLanguage,
                    query: activeQuery,
                    parameters: activeParameters,
                  });
                  setSavedQueriesOpen(true);
                }}
                onHistory={() => {
                  setError("");
                  setLocalPanel("queries");
                }}
                onFullscreen={() => {
                  setQueryOpen(true);
                  setEditorFullscreen((v) => !v);
                }}
                onFormat={formatCurrentQuery}
                mapping={source?.mapping ?? null}
                tables={source?.tables ?? []}
              />
            )}
          </section>
        )}
      </main>
      <footer className="footer">
        <span
          role="status"
          title={
            source?.mapping && !source.sampleScope
              ? "Mapping valid · queries join the mapped tables in this session"
              : undefined
          }
        >
          <span className={`status-dot ${source ? "connected" : ""}`} />
          {notice ||
            (source
              ? source.mapping
                ? source.sampleScope
                  ? "Sample scope · queries cover sampled data only"
                  : "Mapping OK"
                : "Schema only"
              : "Ready to open a dataset")}
        </span>
        <span>
          {source
            ? `${(source.publishedTables ?? source.tables).length} tables · ${source.name}`
            : "Lance + lance-csr"}
          <span className="footer-divider">|</span>
          {provider.mode}
          <span className="footer-divider">|</span>v{APP_VERSION}
        </span>
      </footer>
      {localPanel && source && (
        <Modal
          title={
            (
              {
                visual: "Grouping & virtual properties",
                readiness: "Data access check",
                queries: "Query sessions",
                views: "Saved explorations",
                sheets: "Local output documents",
              } as any
            )[localPanel]
          }
          className="local-tools-modal"
          onClose={() => setLocalPanel(null)}
        >
          {localPanel === "visual" ? (
            <VisualPanel
              source={effective!}
              error={error}
              appliedCount={Object.keys(visualValues).length}
              onChange={updateVisual}
              onApply={() => void applyVisual()}
              busy={!!busy || !!running}
              onCancel={cancelVisual}
            />
          ) : (
            <LocalTools
              key={`${source.sessionId}:${localPanel}`}
              mode={localPanel}
              source={source}
              provider={provider}
              work={localWork}
              onWork={updateLocalWork}
              language={queryLanguage}
              query={activeQuery}
              parameters={activeParameters}
              graph={visibleGraph}
              onQuery={setQueryDefinition}
              onView={restoreView}
              viewSnapshot={keepView}
            />
          )}
        </Modal>
      )}
      {settingsOpen && (
        <SettingsDialog
          graphStyles={
            <GraphStyles
              provider={provider}
              source={effective}
              onApply={async (appearance) => {
                await flushSaves();
                for (const [label, style] of Object.entries(appearance))
                  changeStyle(label, style);
                await flushSaves();
              }}
            />
          }
          mapSettings={
            <MapFileSettings
              provider={provider}
              file={mapFile}
              onChange={setMapFile}
            />
          }
          settings={settings}
          projectName={source?.project?.name}
          onExport={exportProject}
          onImport={beginImport}
          onClose={() => setSettingsOpen(false)}
          onSave={saveSettings}
        />
      )}
      {importDocument && (
        <ImportProjectDialog
          document={importDocument}
          sources={sources}
          chooseSource={provider.chooseSource}
          onClose={() => setImportDocument(null)}
          onImport={async (name, sourcePath) => {
            await projectAction("project-import", {
              document: importDocument,
              name,
              sourcePath,
            });
          }}
        />
      )}
      {pathEnds && source?.mapping && (
        <Modal title="Find path" onClose={() => setPathEnds(null)}>
          <PathPrompt
            from={entityName(pathEnds[0], source)}
            to={entityName(pathEnds[1], source)}
            initial={pathSettings}
            onCancel={() => setPathEnds(null)}
            onRun={(chosen) => void findPath(pathEnds[0], pathEnds[1], chosen)}
          />
        </Modal>
      )}
      {parameterQuery && (
        <Modal
          title={
            parameterQuery.saved.prompt?.title || parameterQuery.saved.name
          }
          onClose={() => setParameterQuery(null)}
        >
          <QueryPrompt
            saved={parameterQuery.saved}
            node={parameterQuery.node}
            onCancel={() => setParameterQuery(null)}
            onRun={(values) =>
              executeSavedQuery(
                parameterQuery.saved,
                values,
                parameterQuery.node,
              )
            }
          />
        </Modal>
      )}
      {savedQueriesOpen && source?.mapping && (
        <Modal
          title="Saved queries"
          className="query-panel"
          onClose={() => {
            setSavedQueriesOpen(false);
            setCreateQuery(null);
          }}
        >
          <SavedQueries
            queries={savedQueriesDraft}
            currentQuery={activeQuery}
            currentParameters={activeParameters}
            currentLanguage={queryLanguage}
            create={createQuery}
            nodeTypes={source.mapping.nodes.map((n) => n.label)}
            hasProject={!!source.project}
            onChange={updateSavedQueries}
            onLoad={loadSavedQuery}
            onRun={runSavedQuery}
            onCreateProject={() => {
              setSavedQueriesOpen(false);
              setCreateQuery(null);
              setOpenDialog(true);
            }}
            onClose={() => {
              setSavedQueriesOpen(false);
              setCreateQuery(null);
            }}
          />
        </Modal>
      )}
      {advancedExpandOpen && source?.mapping && (
        <AdvancedExpand
          source={source}
          theme={settings.theme}
          nodeLimit={settings.nodeLimit}
          nodeDistance={settings.nodeDistance}
          start={expansionStart}
          onClose={() => setAdvancedExpandOpen(false)}
          onCompile={(pattern: ExpansionPattern) =>
            request<CompiledExpansion>("expansion-compile", { pattern })
          }
          onPreview={previewExpansion}
          onAdd={addExpandedGraph}
          onLoadQuery={(compiled: CompiledExpansion) => {
            setQueryDefinition(compiled.query, compiled.parameters);
            setAdvancedExpandOpen(false);
          }}
          onSaveQuery={(compiled: CompiledExpansion) => {
            setQueryDefinition(compiled.query, compiled.parameters);
            setAdvancedExpandOpen(false);
            setSavedQueriesOpen(true);
          }}
        />
      )}
      {openDialog && (
        <Modal title="Open dataset" onClose={() => setOpenDialog(false)}>
          <p className="muted">
            Choose a local Lance dataset, a directory of tables, or a saved
            project.
          </p>
          {provider.chooseSource && (
            <button
              className="wide primary"
              onClick={async () => {
                try {
                  const path = await provider.chooseSource!();
                  if (path) await openSource(path);
                } catch (e) {
                  setError(String(e));
                }
              }}
            >
              <FontAwesomeIcon icon={faFolderOpen} /> Choose folder…
            </button>
          )}
          <label className="field-label">Available sources</label>
          <div className="source-list">
            {sources?.sources.map((s) => (
              <button
                key={s.path}
                onClick={() => openSource(s.path)}
                disabled={!!busy}
              >
                <FontAwesomeIcon icon={faFolderOpen} />
                <span>
                  <strong>{s.name}</strong>
                  <small>{s.path}</small>
                </span>
                <FontAwesomeIcon icon={faArrowRight} />
              </button>
            ))}
          </div>
          <p className="small muted">
            Data root: {sources?.root ?? "Connecting…"}
          </p>
          {error && (
            <p className="form-error" role="alert">
              <ErrorText message={error} />
            </p>
          )}
          <SourcePath onOpen={openSource} busy={!!busy} />
          <ProjectsSection
            provider={provider}
            source={source}
            onAction={projectAction}
            onImport={beginImport}
          />
        </Modal>
      )}
      {mappingDialog && !reviewRequestId && source && (
        <Modal
          title={
            reviewStatus?.newTables.length
              ? "Review new tables"
              : reviewStatus?.validated
                ? "Edit mapping"
                : "Review graph"
          }
          className="graph-review-modal"
          onClose={() => setMappingDialog(false)}
        >
          <GraphReview
            source={source}
            rpc={request}
            validated={reviewStatus?.validated}
            initial={reviewDraft}
            onClose={() => setMappingDialog(false)}
            onAccepted={(value) => {
              acceptSource(value);
              setMappingDialog(false);
            }}
          />
        </Modal>
      )}
    </div>
  );
}

import { faDatabase as faDatabaseIcon } from "@fortawesome/free-solid-svg-icons";

/** Saved projects, listed in the Open dataset dialog next to the sources they open. */
function ProjectsSection({
  provider,
  source,
  onAction,
  onImport,
}: {
  provider: Provider;
  source: Source | null;
  onAction: (op: string, extra: Record<string, unknown>) => Promise<void>;
  onImport: () => Promise<void>;
}) {
  const [projects, setProjects] = useState<ProjectInfo[]>([]),
    [name, setName] = useState(""),
    [edit, setEdit] = useState<{
      project: ProjectInfo;
      action: "rename" | "delete";
    } | null>(null),
    [busy, setBusy] = useState(false),
    [loaded, setLoaded] = useState(false),
    [error, setError] = useState("");
  async function refresh() {
    setProjects(await provider.rpc<ProjectInfo[]>({ op: "projects" }));
    setLoaded(true);
  }
  useEffect(() => {
    refresh().catch((error) => setError(String(error)));
  }, [provider]);
  async function act(op: string, extra: Record<string, unknown>) {
    setBusy(true);
    setError("");
    try {
      await onAction(op, extra);
      if (op === "project-rename" || op === "project-delete") {
        setEdit(null);
        setName("");
        await refresh();
      }
    } catch (error) {
      setError(String(error));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <label className="field-label">Saved projects</label>
      <p className="small muted">
        A project saves a dataset with its appearance, query, layouts, and
        display settings. Changes save automatically.
      </p>
      <button
        disabled={busy}
        onClick={() => onImport().catch((failure) => setError(String(failure)))}
      >
        <FontAwesomeIcon icon={faFileImport} /> Import project JSON…
      </button>
      <div className="project-list" aria-label="Saved projects">
        {!loaded && !error && <p className="muted">Loading projects…</p>}
        {loaded && !projects.length && (
          <p className="muted">No projects yet.</p>
        )}
        {projects.map((project) => (
          <div className="project-row" key={project.id}>
            <button
              className="project-open"
              disabled={busy}
              aria-label={`Open project ${project.name}`}
              onClick={() => act("project-open", { id: project.id })}
            >
              <FontAwesomeIcon icon={faFolderOpen} />
              <span>
                <strong>{project.name}</strong>
                <small>{project.path}</small>
              </span>
              {source?.project?.id === project.id && (
                <span className="muted">Open</span>
              )}
            </button>
            <details className="project-menu" data-popup>
              <summary
                aria-label={`Actions for ${project.name}`}
                title={`Actions for ${project.name}`}
              >
                <FontAwesomeIcon icon={faEllipsis} />
              </summary>
              <div>
                {(["rename", "delete"] as const).map((action) => (
                  <button
                    key={action}
                    disabled={busy}
                    onClick={(event) => {
                      setEdit({ project, action });
                      setName(project.name);
                      event.currentTarget
                        .closest("details")
                        ?.removeAttribute("open");
                    }}
                  >
                    <FontAwesomeIcon
                      icon={action === "rename" ? faPen : faTrash}
                    />
                    {action === "rename" ? "Rename" : "Delete"}
                  </button>
                ))}
              </div>
            </details>
          </div>
        ))}
      </div>
      {edit?.action === "delete" ? (
        <div className="project-edit">
          <p>
            Delete <strong>{edit.project.name}</strong>?
          </p>
          <p className="muted">
            This removes the saved project configuration. Your database files
            are kept.
          </p>
          <div className="dialog-actions">
            <button
              disabled={busy}
              onClick={() => {
                setEdit(null);
                setName("");
              }}
            >
              Cancel
            </button>
            <button
              className="danger"
              disabled={busy}
              onClick={() => act("project-delete", { id: edit.project.id })}
            >
              Delete project
            </button>
          </div>
        </div>
      ) : (
        (edit || source) && (
          <form
            className="project-edit"
            onSubmit={(event) => {
              event.preventDefault();
              act(edit ? "project-rename" : "project-create", {
                name,
                ...(edit ? { id: edit.project.id } : {}),
              });
            }}
          >
            <label className="field-label" htmlFor="project-name">
              {edit ? "Rename project" : "Create from current source"}
            </label>
            <input
              id="project-name"
              autoComplete="off"
              required
              maxLength={80}
              value={name}
              placeholder="Project name"
              disabled={busy || (!edit && !source)}
              onChange={(event) => setName(event.target.value)}
            />
            <p className="small muted">
              {edit ? edit.project.path : `Source: ${source!.path}`}
            </p>
            <div className="dialog-actions">
              {edit && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setEdit(null);
                    setName("");
                  }}
                >
                  Cancel
                </button>
              )}
              <button
                className="primary"
                disabled={busy || !name.trim() || (!edit && !source)}
              >
                <FontAwesomeIcon icon={edit ? faCheck : faPlus} />
                {busy ? "Saving…" : edit ? "Save name" : "Create project"}
              </button>
            </div>
          </form>
        )
      )}
      {error && (
        <p className="form-error" role="alert">
          <ErrorText message={error} />
        </p>
      )}
    </>
  );
}

/** Review a portable project before creating an independent local project. */
function ImportProjectDialog({
  document,
  sources,
  chooseSource,
  onClose,
  onImport,
}: {
  document: ProjectExport;
  sources: Sources | null;
  chooseSource?: () => Promise<string | null>;
  onClose: () => void;
  onImport: (name: string, sourcePath: string) => Promise<void>;
}) {
  const [name, setName] = useState(document.name),
    [sourcePath, setSourcePath] = useState(document.sourcePath),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  return (
    <Modal title="Import project" onClose={() => !busy && onClose()}>
      <p className="muted">
        This creates a new project. Existing projects and database files stay in
        place.
      </p>
      <div className="import-summary">
        <strong>Configuration preview</strong>
        <span>
          {document.workspace.mapping?.nodes?.length ?? 0} node types ·{" "}
          {document.workspace.mapping?.edges?.length ?? 0} relationship types
        </span>
        <span>
          {Object.keys(document.workspace.appearance ?? {}).length} appearance
          settings · {document.workspace.savedQueries?.length ?? 0} saved
          queries
        </span>
      </div>
      <form
        onSubmit={async (event) => {
          event.preventDefault();
          setBusy(true);
          setError("");
          try {
            await onImport(name, sourcePath);
          } catch (failure) {
            setError(String(failure));
          } finally {
            setBusy(false);
          }
        }}
      >
        <label className="field-label" htmlFor="import-project-name">
          New project name
        </label>
        <input
          id="import-project-name"
          value={name}
          maxLength={80}
          required
          disabled={busy}
          onChange={(event) => setName(event.target.value)}
        />
        <label className="field-label" htmlFor="import-source-path">
          Database source
        </label>
        <input
          id="import-source-path"
          list="import-sources"
          value={sourcePath}
          required
          disabled={busy}
          onChange={(event) => setSourcePath(event.target.value)}
        />
        <datalist id="import-sources">
          {sources?.sources.map((candidate) => (
            <option key={candidate.path} value={candidate.path}>
              {candidate.name}
            </option>
          ))}
        </datalist>
        {chooseSource && (
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              chooseSource()
                .then((path) => path && setSourcePath(path))
                .catch((failure) => setError(String(failure)))
            }
          >
            Choose source folder…
          </button>
        )}
        <p className="small muted">
          The source must be inside the configured data root. Its mapping is
          checked before import.
        </p>
        {error && (
          <p className="form-error" role="alert">
            <ErrorText message={error} />
          </p>
        )}
        <div className="dialog-actions">
          <button type="button" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button
            className="primary"
            disabled={busy || !name.trim() || !sourcePath.trim()}
          >
            {busy ? "Importing…" : "Create project"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

/** Save application preferences explicitly, with native form bounds and inline feedback. */
function SettingsDialog({
  graphStyles,
  mapSettings,
  settings,
  projectName,
  onClose,
  onSave,
  onExport,
  onImport,
}: {
  graphStyles: React.ReactNode;
  mapSettings: React.ReactNode;
  settings: Settings;
  projectName?: string;
  onClose: () => void;
  onSave: (settings: Settings) => Promise<Settings>;
  onExport: () => Promise<void>;
  onImport: () => Promise<void>;
}) {
  const [theme, setTheme] = useState(settings.theme),
    [limit, setLimit] = useState(String(settings.nodeLimit)),
    [distance, setDistance] = useState(String(settings.nodeDistance)),
    [budget, setBudget] = useState(String(settings.embeddingBudgetMib)),
    [status, setStatus] = useState(""),
    [saving, setSaving] = useState(false);
  return (
    <Modal title="Settings" onClose={onClose}>
      <details className="keyboard-shortcuts">
        <summary>Keyboard shortcuts</summary>
        <p className="small muted">
          Mod means Command on macOS and Ctrl elsewhere.
        </p>
        <h3>Cypher editor</h3>
        <p className="small muted">Focus the editor to use these shortcuts.</p>
        <table>
          <thead>
            <tr>
              <th>Shortcut</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody>
            {[
              ["Mod + Enter", "Run query"],
              ["Mod + S", "Open saved-query authoring"],
              ["Mod + E", "Expand or restore the editor"],
              ["Mod + R", "Search local query history"],
              ["Alt + Shift + F / Ctrl + Shift + F", "Format query"],
              ["Tab", "Accept the highlighted completion"],
              ["Mod + F", "Find and replace"],
              ["Mod + D", "Select the next matching word"],
              ["Alt + Up / Down", "Move a line"],
              ["Mod + Shift + K", "Delete a line"],
              ["Alt + drag", "Select a rectangular text region"],
            ].map(([shortcut, action]) => (
              <tr key={shortcut}>
                <td>
                  <kbd>{shortcut}</kbd>
                </td>
                <td>{action}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <h3>Graph and menus</h3>
        <table>
          <thead>
            <tr>
              <th>Shortcut</th>
              <th>Action</th>
            </tr>
          </thead>
          <tbody>
            {[
              ["Mod / Shift + click", "Add or remove a graph selection"],
              ["Ctrl + drag", "Select graph records with a rectangle"],
              ["Double-click a node", "Expand or collapse its neighbors"],
              ["Arrow keys / Home / End", "Navigate a graph action menu"],
              ["Escape", "Close a menu or dialog"],
              [
                "Arrow keys / keypad 2, 4, 6, 8",
                "Pan the Query Builder pattern canvas",
              ],
              ["+ / −", "Zoom the Query Builder pattern canvas"],
              ["Home / keypad 5", "Fit the Query Builder pattern canvas"],
            ].map(([shortcut, action]) => (
              <tr key={shortcut}>
                <td>
                  <kbd>{shortcut}</kbd>
                </td>
                <td>{action}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
      <form
        onSubmit={async (event) => {
          event.preventDefault();
          setSaving(true);
          setStatus("");
          try {
            await onSave({
              theme,
              nodeLimit: Number(limit),
              nodeDistance: Number(distance),
              embeddingBudgetMib: Number(budget),
            });
            setStatus("Saved");
          } catch (error) {
            setStatus(String(error));
          } finally {
            setSaving(false);
          }
        }}
      >
        <fieldset className="theme-setting" disabled={saving}>
          <legend>Appearance</legend>
          <div className="theme-options" role="group" aria-label="Color mode">
            {(["light", "dark"] as const).map((mode) => (
              <button
                type="button"
                key={mode}
                aria-pressed={theme === mode}
                onClick={() => {
                  setTheme(mode);
                  setStatus("");
                }}
              >
                <FontAwesomeIcon icon={mode === "light" ? faSun : faMoon} />
                {mode === "light" ? "Light" : "Dark"}
              </button>
            ))}
          </div>
        </fieldset>
        <h3>Limits</h3>
        <label className="field-label" htmlFor="graph-node-limit">
          Maximum nodes displayed
        </label>
        <input
          id="graph-node-limit"
          type="number"
          min="1"
          max="5000"
          step="1"
          required
          aria-describedby="node-limit-help"
          value={limit}
          disabled={saving}
          onChange={(event) => {
            setLimit(event.target.value);
            setStatus("");
          }}
        />
        <p id="node-limit-help" className="small muted settings-help">
          Default 500, maximum 5,000. Re-sample or rerun the query to load more.
        </p>
        <label className="field-label" htmlFor="graph-node-distance">
          Node distance · {distance} graph units
        </label>
        <input
          id="graph-node-distance"
          type="range"
          min="30"
          max="300"
          step="5"
          value={distance}
          disabled={saving}
          onChange={(event) => {
            setDistance(event.target.value);
            setStatus("");
          }}
        />
        <p className="small muted settings-help">
          Gap between linked nodes in Force layout, which widens as more nodes
          are shown; fixed layouts use their own spacing.
        </p>
        <label className="field-label" htmlFor="embedding-budget">
          Embedding memory (MiB)
        </label>
        <input
          id="embedding-budget"
          type="number"
          min="64"
          max="65536"
          step="64"
          required
          aria-describedby="embedding-budget-help"
          value={budget}
          disabled={saving}
          onChange={(event) => {
            setBudget(event.target.value);
            setStatus("");
          }}
        />
        <p id="embedding-budget-help" className="small muted settings-help">
          Default 512. The embedding viewer loads as many rows as fit; larger
          tables are sampled evenly. 512 MiB holds about 175,000 768-dimension
          vectors.
        </p>
        <div className="dialog-actions">
          <span role="status">{status}</span>
          <button type="submit" className="primary" disabled={saving}>
            {saving ? "Saving…" : "Save settings"}
          </button>
        </div>
      </form>
      {graphStyles}
      {mapSettings}
      <section className="settings-about">
        <h3>About DataProbe</h3>
        <p className="small muted">
          Version {APP_VERSION}. Explores Lance datasets as graphs with
          read-only Cypher, powered by{" "}
          <a
            href="https://lance-csr.hdclabs.ai/"
            target="_blank"
            rel="noreferrer"
          >
            lance-csr
          </a>
          .
        </p>
        <p className="small muted">
          <a
            href="https://github.com/hyperdimensionalcomputingai/DataProbe"
            target="_blank"
            rel="noreferrer"
          >
            Source on GitHub
          </a>{" "}
          · Maintained by{" "}
          <a
            href="https://www.hyperdimensionalcomputing.ai"
            target="_blank"
            rel="noreferrer"
          >
            HDC Labs
          </a>
        </p>
      </section>
      <div className="settings-transfer">
        <button
          disabled={!projectName || saving}
          onClick={() =>
            onExport().catch((failure) => setStatus(String(failure)))
          }
        >
          <FontAwesomeIcon icon={faFileExport} /> Export project JSON
        </button>
        <button
          disabled={saving}
          onClick={() =>
            onImport().catch((failure) => setStatus(String(failure)))
          }
        >
          <FontAwesomeIcon icon={faFileImport} /> Import project JSON…
        </button>
        {!projectName && (
          <p className="small muted">Open a project to export its settings.</p>
        )}
      </div>
    </Modal>
  );
}

function SourcePath({
  onOpen,
  busy,
}: {
  onOpen: (path: string) => void;
  busy: boolean;
}) {
  const [path, setPath] = useState("");
  return (
    <form
      className="source-path"
      onSubmit={(e) => {
        e.preventDefault();
        onOpen(path);
      }}
    >
      <label className="field-label" htmlFor="source-path">
        Or enter a path inside the data root
      </label>
      <div>
        <input
          id="source-path"
          value={path}
          onChange={(e) => setPath(e.target.value)}
          placeholder="/path/to/dataset.lance"
        />
        <button disabled={!path || busy}>Open</button>
      </div>
    </form>
  );
}

function Schema({
  source,
  theme,
  nodeDistance,
  selected,
  onSelect,
  onMapping,
  layout,
  onLayoutChange,
  display,
  gate,
}: {
  source: Source;
  theme: Settings["theme"];
  nodeDistance: number;
  selected: Selection;
  onSelect: (entity: Entity) => void;
  onMapping: () => void;
  layout?: Layout;
  onLayoutChange: (layout: Layout) => void;
  display: "graph" | "tables";
  /** The schema views describe only a mapping that passed validation. */
  gate: "ready" | "checking" | "stale";
}) {
  const graph = useMemo(
    () => schemaGraph(source),
    [source.sourceId, source.mapping, source.tables, source.publishedTables],
  );
  const [unmapped, setUnmapped] = useState(() => {
    try {
      return localStorage.getItem("dataprobe:schema-unmapped") === "1";
    } catch {
      return false;
    }
  });
  if (source.mapping && gate !== "ready")
    return (
      <div className="empty-state compact">
        <div className="empty-symbol">
          <FontAwesomeIcon icon={faDiagramProject} />
        </div>
        <h2>
          {gate === "checking"
            ? "Checking the mapping…"
            : "The schema views need a validated mapping."}
        </h2>
        <p>
          {gate === "checking"
            ? "Probe compares the saved mapping with the tables before drawing them."
            : "The tables or the mapping changed since the mapping was last checked, or the review is not finished."}
        </p>
        {gate === "stale" && (
          <div className="empty-actions">
            <button className="primary" onClick={onMapping}>
              Review mapping
            </button>
          </div>
        )}
      </div>
    );
  if (!source.mapping)
    return (
      <div className="schema-raw">
        <div className="section-heading">
          <h2>Source tables</h2>
          <button onClick={onMapping}>Load graph mapping</button>
        </div>
        {(source.publishedTables ?? source.tables).map((table) => (
          <details key={table.name} className="raw-table">
            <summary>
              <FontAwesomeIcon icon={faTable} />
              {table.name}
              <span>{table.fields.length} properties</span>
            </summary>
            <Fields fields={table.fields} />
          </details>
        ))}
      </div>
    );
  const selectedId =
    selected?.kind === "type"
      ? schemaNodeId(selected.label)
      : selected?.kind === "relationship"
        ? `schema:edge:${selected.label.toLowerCase()}`
        : null;
  const picker = (
    <select
      className="schema-select"
      aria-label="Inspect schema type"
      value={selectedId ?? ""}
      onChange={(event) => {
        const entity = [...graph.nodes, ...graph.edges].find(
          (entity) => entity.id === event.target.value,
        );
        if (entity) onSelect(entity);
      }}
    >
      <option value="">Inspect a type…</option>
      <optgroup label="Node types">
        {graph.nodes.map((node) => (
          <option key={node.id} value={node.id}>
            {node.label} · {node.schemaCount?.toLocaleString() ?? "?"} nodes
          </option>
        ))}
      </optgroup>
      <optgroup label="Relationship types">
        {graph.edges.map((edge) => (
          <option key={edge.id} value={edge.id}>
            {edge.label} · {edge.schemaCount?.toLocaleString() ?? "?"}{" "}
            relationships
          </option>
        ))}
      </optgroup>
    </select>
  );
  const used = new Set([
    ...source.mapping.nodes.map((n) => n.table),
    ...source.mapping.edges.map((e) => e.table),
  ]);
  const unmappedCount = (source.publishedTables ?? source.tables).filter(
    (t) => !used.has(t.name),
  ).length;
  if (display === "tables")
    return (
      <>
        <SchemaTables
          // Accepting a changed mapping issues a new session, which starts a fresh layout.
          key={`${graphScope(source, true)}:${source.sessionId}`}
          source={source}
          scope={graphScope(source, true)}
          unmapped={unmapped}
          selected={
            selected?.kind === "type" || selected?.kind === "relationship"
              ? selected
              : null
          }
          onSelect={(kind, label) =>
            onSelect(
              (kind === "type" ? graph.nodes : graph.edges).find(
                (entity) => entity.label === label,
              )!,
            )
          }
        />
        <div className="graph-context">
          <span className="live-dot" />
          Tables<span>·</span>
          {used.size} mapped tables<span>·</span>
          {source.mapping.edges.length * 2} connections
          <label className="schema-unmapped">
            <input
              type="checkbox"
              checked={unmapped}
              disabled={!unmappedCount}
              onChange={(event) => {
                setUnmapped(event.target.checked);
                try {
                  localStorage.setItem(
                    "dataprobe:schema-unmapped",
                    event.target.checked ? "1" : "",
                  );
                } catch {
                  /* The option is a convenience without storage. */
                }
              }}
            />
            Show unmapped tables ({unmappedCount})
          </label>
          {picker}
        </div>
      </>
    );
  return (
    <>
      <GraphCanvas
        key={`${source.project?.id ?? ""}:${source.sourceId}`}
        graph={graph}
        source={source}
        selected={selectedId}
        onSelect={onSelect}
        schema
        theme={theme}
        nodeDistance={nodeDistance}
        savedLayout={layout}
        onLayoutChange={onLayoutChange}
      />
      <div className="graph-context">
        <span className="live-dot" />
        Schema graph<span>·</span>
        {graph.nodes.length} node types<span>·</span>
        {graph.edges.length} relationship types
        {picker}
      </div>
    </>
  );
}

function RelationshipInspector({
  source,
  label,
}: {
  source: Source;
  label: string;
}) {
  const edge = source.mapping!.edges.find((edge) => edge.label === label)!;
  const table = (source.publishedTables ?? source.tables).find(
    (table) => table.name === edge.table,
  )!;
  return (
    <>
      <div className="inspector-identity">
        <span className="entity-icon">
          <FontAwesomeIcon icon={faArrowRight} />
        </span>
        <div>
          <h2>{edge.label}</h2>
          <p>
            {edge.sourceType} → {edge.targetType}
          </p>
        </div>
      </div>
      <p className="small muted">
        {edge.table} ·{" "}
        {edge.key
          ? `record key: ${edge.key}`
          : "grouped by source, destination, and type"}
      </p>
      <p className="small muted">
        Endpoints: {edge.source} → {edge.target}
      </p>
      <p className="small muted">
        Table version {table.version} ·{" "}
        {table.rows?.toLocaleString() ?? "Unknown"} rows
      </p>
      {!edge.key && (
        <p className="small muted">
          Only endpoint columns apply to the grouped relationship. Inspect its
          underlying records for other properties, or choose a record identity
          in Edit mapping.
        </p>
      )}
      {source.workspace.review?.warnings
        ?.filter((warning) => warning.table === edge.table)
        .map((warning) => (
          <p
            key={`${warning.kind}:${warning.column}`}
            className="small warning"
          >
            <FontAwesomeIcon icon={faTriangleExclamation} /> {warning.message}
          </p>
        ))}
      <Fields fields={table.fields} />
    </>
  );
}

function TypeInspector({
  source,
  label,
  onChange,
  onReset,
  saveStatus,
}: {
  source: Source;
  label: string;
  onChange: (style: Appearance) => void;
  onReset: () => void;
  saveStatus: string;
}) {
  const node = source.mapping!.nodes.find((n) => n.label === label)!;
  const table = (source.publishedTables ?? source.tables).find(
    (t) => t.name === node.table,
  )!;
  const style = typeStyle(source, label);
  const [search, setSearch] = useState("");
  const [iconLimit, setIconLimit] = useState(24);
  const matches = Object.entries(icons).filter(([name]) =>
    name.includes(search.trim().toLowerCase().replaceAll(" ", "-")),
  );
  return (
    <>
      <div className="inspector-identity">
        <span
          className="entity-icon"
          style={{ color: style.color, background: style.color + "18" }}
        >
          <FontAwesomeIcon icon={iconFor(style.icon)} />
        </span>
        <div>
          <h2>{label}</h2>
          <p>
            {node.table} · key: {node.key}
          </p>
        </div>
      </div>
      <p className="small muted">
        Table version {table.version} ·{" "}
        {table.rows?.toLocaleString() ?? "Unknown"} rows
      </p>
      <details open className="inspector-section">
        <summary>
          Properties <span>{table.fields.length}</span>
        </summary>
        <Fields fields={table.fields} />
      </details>
      <details className="inspector-section appearance-section">
        <summary>
          <FontAwesomeIcon icon={faSliders} /> Appearance
        </summary>
        <p className="small muted">
          Applies to every {label} node across graph views.
        </p>
        <label className="field-label" htmlFor="icon-search">
          Icon{" "}
          <span>{Object.keys(icons).length.toLocaleString()} Free icons</span>
        </label>
        <div className="search-box">
          <FontAwesomeIcon icon={faMagnifyingGlass} />
          <input
            id="icon-search"
            placeholder="Find an icon"
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              setIconLimit(24);
            }}
          />
        </div>
        <div className="icon-picker">
          {matches.slice(0, iconLimit).map(([name, icon]) => (
            <button
              key={name}
              title={name}
              aria-label={`Use ${name} icon`}
              aria-pressed={iconFor(style.icon).iconName === name}
              className={
                iconFor(style.icon).iconName === name ? "selected" : ""
              }
              onClick={() => onChange({ ...style, icon: `solid:${name}` })}
            >
              <FontAwesomeIcon icon={icon} />
            </button>
          ))}
        </div>
        {matches.length > iconLimit && (
          <button
            className="more-icons"
            onClick={() => setIconLimit((limit) => limit + 24)}
          >
            Show more · {matches.length - iconLimit} remaining
          </button>
        )}
        {!matches.length && <p className="small muted">No matching icons.</p>}
        <label className="field-label">Color</label>
        <div className="color-picker">
          {palette.map((color) => (
            <button
              key={color}
              aria-label={`Use color ${color}`}
              aria-pressed={style.color === color}
              style={{ backgroundColor: color }}
              onClick={() => onChange({ ...style, color })}
            >
              {style.color === color && <FontAwesomeIcon icon={faCheck} />}
            </button>
          ))}
          <input
            aria-label="Custom node color"
            type="color"
            value={style.color}
            onChange={(e) => onChange({ ...style, color: e.target.value })}
          />
        </div>
        <label className="field-label" htmlFor="node-size">
          Node size <span>{style.size}px radius</span>
        </label>
        <input
          id="node-size"
          aria-label="Node size"
          type="range"
          min="5"
          max="24"
          value={style.size}
          onChange={(e) => onChange({ ...style, size: Number(e.target.value) })}
        />
        <div className="range-labels">
          <span>Small</span>
          <span>Large</span>
        </div>
        <label className="field-label" htmlFor="display-property">
          Display name
        </label>
        <select
          id="display-property"
          value={style.display ?? ""}
          onChange={(e) =>
            onChange({ ...style, display: e.target.value || null })
          }
        >
          <option value="">Type + ID</option>
          {table.fields
            .filter((f) => !f.children.length)
            .map((f) => (
              <option key={f.name}>{f.name}</option>
            ))}
        </select>
        <DisplayLabels key={node.label} style={style} onChange={onChange} />
        <MapColumns
          key={`map:${node.label}`}
          label={label}
          style={style}
          fields={table.fields}
          onChange={onChange}
        />
        <div className="save-row">
          <span role="status">{saveStatus || "Saved automatically"}</span>
          <button onClick={onReset}>Reset type</button>
          {saveStatus.startsWith("Unsaved") && (
            <button onClick={() => onChange(style)}>Retry</button>
          )}
        </div>
      </details>
    </>
  );
}

/** Latitude and longitude columns place a node type on the Map layout; they save as a pair. */
function MapColumns({
  label,
  style,
  fields,
  onChange,
}: {
  label: string;
  style: Appearance;
  fields: Field[];
  onChange: (style: Appearance) => void;
}) {
  const [draft, setDraft] = useState({
    latitude: style.latitude ?? "",
    longitude: style.longitude ?? "",
  });
  // A reset or an applied style changes the saved pair; a half-chosen pair is only a draft.
  useEffect(
    () =>
      setDraft({
        latitude: style.latitude ?? "",
        longitude: style.longitude ?? "",
      }),
    [style.latitude, style.longitude],
  );
  const numeric = fields.filter(
    (f) => !f.children.length && numericType(f.dataType),
  );
  function pick(next: typeof draft) {
    setDraft(next);
    if (!!next.latitude === !!next.longitude)
      onChange({
        ...style,
        latitude: next.latitude || null,
        longitude: next.longitude || null,
      });
  }
  return (
    <fieldset className="map-columns">
      <legend className="field-label">Map location</legend>
      {(["latitude", "longitude"] as const).map((axis) => (
        <label key={axis}>
          <span>{axis === "latitude" ? "Latitude" : "Longitude"}</span>
          <select
            aria-label={`${axis === "latitude" ? "Latitude" : "Longitude"} column`}
            value={draft[axis]}
            onChange={(e) => pick({ ...draft, [axis]: e.target.value })}
          >
            <option value="">None</option>
            {numeric.map((f) => (
              <option key={f.name}>{f.name}</option>
            ))}
          </select>
        </label>
      ))}
      <p className="small muted">
        {!numeric.length
          ? `${label} has no numeric columns to place it on the Map layout.`
          : !!draft.latitude !== !!draft.longitude
            ? "Choose both columns to place this type on the Map layout."
            : "WGS84 degrees. Records without valid values wait in the Not on map tray."}
      </p>
    </fieldset>
  );
}

export function EntityInspector({
  entity,
  source,
  virtualValues,
  rpc,
}: {
  rpc: (op: string, body?: Record<string, unknown>) => Promise<any>;
  entity: Entity;
  source: Source;
  virtualValues?: Record<string, Value>;
}) {
  const fields =
    (source.publishedTables ?? source.tables).find(
      (t) => t.name === entity.table,
    )?.fields ?? [];
  const style = typeStyle(source, entity.label);
  const dimension = (key: string) => {
    const field = fields.find((f) => f.name === key);
    return field ? embeddingDimension(field) : 0;
  };
  // Raw vectors mean little to a reader, so they go after the metadata.
  const entries = Object.entries({
    ...entity.properties,
    ...virtualValues,
  }).sort(([a], [b]) => Number(dimension(a) > 0) - Number(dimension(b) > 0));
  return (
    <>
      <div className="inspector-identity">
        <span
          className="entity-icon"
          style={{ color: style.color, background: style.color + "18" }}
        >
          <FontAwesomeIcon
            icon={entity.source ? faArrowRight : iconFor(style.icon)}
          />
        </span>
        <div>
          <span className="type-tag">{entity.label}</span>
          <h2>{entity.source ? entity.label : entityName(entity, source)}</h2>
        </div>
      </div>
      <div className="source-context">
        <FontAwesomeIcon icon={faTable} />
        {entity.table}
        <span>
          {entity.source && Array.isArray(entity.key)
            ? "Grouped by source and destination"
            : `ID ${String(entity.key)}`}
        </span>
      </div>
      {entity.source && Array.isArray(entity.key) && (
        <RelationshipRecords
          key={`${source.sessionId}:${entity.id}`}
          entity={entity}
          rpc={rpc}
        />
      )}
      <div className="property-list">
        {entries.map(([key, value]) => (
          <div className="property" key={key}>
            <div className="property-key">
              <strong>{key}</strong>
              <code>
                {source.workspace.visual?.properties.some(
                  (p) => p.label === entity.label && p.name === key,
                )
                  ? "Virtual value"
                  : (fields.find((f) => f.name === key)?.dataType ?? "Value")}
              </code>
              <Copy value={value} />
            </div>
            {dimension(key) && value !== null ? (
              <HiddenValues value={value} count={dimension(key)} />
            ) : (
              <ValueView value={value} />
            )}
          </div>
        ))}
      </div>
    </>
  );
}
export function RelationshipRecords({
  entity,
  rpc,
}: {
  entity: Entity;
  rpc: (op: string, body?: Record<string, unknown>) => Promise<any>;
}) {
  const [offset, setOffset] = useState(0),
    [page, setPage] = useState<any>(null),
    [selected, setSelected] = useState(0),
    [error, setError] = useState("");
  useEffect(() => {
    let cancelled = false;
    const requestId = crypto.randomUUID();
    setPage(null);
    setError("");
    rpc("relationship-records", { id: entity.id, offset, requestId })
      .then((value) => {
        if (!cancelled) {
          setPage(value);
          setSelected(0);
        }
      })
      .catch((e) => {
        if (!cancelled) setError(String(e));
      });
    return () => {
      cancelled = true;
    };
  }, [entity.id, offset]);
  return (
    <section aria-label="Underlying relationship records">
      <h3>Records {page ? `· ${page.totalRows}` : ""}</h3>
      <p className="small muted">
        These records share the same source, destination, and type. Select a
        record to inspect its properties.
      </p>
      {error && <p role="alert">{error}</p>}
      {!page && !error && <p role="status">Loading records…</p>}
      {page && (
        <>
          <label>
            Record
            <select
              value={selected}
              onChange={(e) => setSelected(Number(e.target.value))}
            >
              {page.rows.map((_: unknown, i: number) => (
                <option key={i} value={i}>
                  Record {offset + i + 1}
                </option>
              ))}
            </select>
          </label>
          <div className="dialog-actions">
            <button
              disabled={!offset}
              onClick={() => setOffset(Math.max(0, offset - 100))}
            >
              Previous 100
            </button>
            <button
              disabled={offset + page.rows.length >= page.totalRows}
              onClick={() => setOffset(offset + 100)}
            >
              Next 100
            </button>
          </div>
          {Object.entries(page.rows[selected] ?? {}).map(([name, value]) => (
            <div className="property" key={name}>
              <div className="property-key">
                <strong>{name}</strong>
                <Copy value={value as Value} />
              </div>
              <ValueView value={value as Value} />
            </div>
          ))}
        </>
      )}
    </section>
  );
}

/** Embedding values stay hidden until asked for; the copy button still copies them. */
function HiddenValues({ value, count }: { value: Value; count: number }) {
  const [shown, setShown] = useState(false);
  return (
    <>
      <button
        className="value-more"
        aria-expanded={shown}
        onClick={() => setShown(!shown)}
      >
        {shown ? "Hide values" : `Show ${count.toLocaleString()} values`}
      </button>
      {shown && <ValueView value={value} />}
    </>
  );
}
function Copy({ value }: { value: Value }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      className="copy"
      aria-label="Copy value"
      title={copied ? "Copied" : "Copy value"}
      onClick={() => {
        navigator.clipboard
          .writeText(
            typeof value === "string" ? value : JSON.stringify(value, null, 2),
          )
          .then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1200);
          })
          .catch(() => setCopied(false));
      }}
    >
      <FontAwesomeIcon icon={copied ? faCheck : faCopy} />
    </button>
  );
}
/** Read nested values as labeled paths instead of drilling through one disclosure per level. */
function Fields({ fields }: { fields: Field[] }) {
  return (
    <div className="field-list">
      {fields.map((f) => (
        <div className="schema-field" key={f.name}>
          <div>
            <strong>{f.name}</strong>
            <code>
              {f.dataType}
              {f.nullable ? " · nullable" : ""}
            </code>
          </div>
          {f.children.length > 0 && (
            <details>
              <summary>Nested fields</summary>
              <Fields fields={f.children} />
            </details>
          )}
        </div>
      ))}
    </div>
  );
}

function Modal({
  title,
  className,
  onClose,
  children,
}: {
  title: string;
  className?: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    ref.current?.showModal();
    return () => ref.current?.close();
  }, []);
  return (
    <dialog
      ref={ref}
      className={`modal ${className ?? ""}`}
      onCancel={(event) => {
        event.preventDefault();
        const openPopups = ref.current?.querySelectorAll<HTMLDetailsElement>(
          "details[data-popup][open]",
        );
        const popup = openPopups?.[openPopups.length - 1];
        if (popup) {
          popup.open = false;
          popup.querySelector("summary")?.focus();
          return;
        }
        onClose();
      }}
    >
      <div className="modal-heading">
        <h2>{title}</h2>
        <button aria-label="Close dialog" onClick={onClose}>
          <FontAwesomeIcon icon={faXmark} />
        </button>
      </div>
      {children}
    </dialog>
  );
}

// The page's payload types (web/types.d.ts) checked against the server's (SF-186). Compiled only by
// tsconfig.web-types.json (npm run typecheck), never run: the page's types are global names, the
// server's come in by namespaced type imports, so the two never clash.
//
// Each entry of Checks is named after the page type it checks and reads the server's type from the
// value the page receives it in: a route function's (awaited) return type, or a field or element of
// it. An object type passes when the server's type is assignable to the page's and the page claims
// no key the server lacks, at any depth (Copy); a string union passes when both are the same union
// (Same). A failure fails `npm run typecheck` with the page type's name and what differs.
//
// test/web-types.test.ts reads this file as text: every top-level type of web/types.d.ts is a key
// of Checks or is named in PAGE_ONLY or KNOWN_DRIFT.
/// <reference path="../../web/types.d.ts" />
import type * as Changes from '../../src/changes.js';
import type * as Coordinator from '../../src/coordinator.js';
import type * as CoordinatorSkills from '../../src/coordinator-skills.js';
import type * as Dashboard from '../../src/dashboard.js';
import type * as DashboardArchives from '../../src/dashboard-archives.js';
import type * as DashboardDelivery from '../../src/dashboard-delivery.js';
import type * as DashboardLandings from '../../src/dashboard-landings.js';
import type * as DashboardReads from '../../src/dashboard-reads.js';
import type * as DashboardWorkflow from '../../src/dashboard-workflow.js';
import type * as DashboardWorkflowCatalog from '../../src/dashboard-workflow-catalog.js';
import type * as ExecutionDto from '../../src/execution/dto.js';
import type * as FindingsKinds from '../../src/findings-kinds.js';
import type * as Goals from '../../src/goals.js';
import type * as IssueImport from '../../src/issue-import.js';
import type * as JiraPlan from '../../src/jira-plan.js';
import type * as SetupTicket from '../../src/setup-ticket.js';
import type * as WorkflowSchema from '../../src/workflow-schema.js';
import type * as JobStream from '../../src/job-stream.js';
import type * as Prototypes from '../../src/prototypes.js';
import type * as ReadyToTest from '../../src/ready-to-test.js';
import type * as SkillUses from '../../src/skill-uses.js';
import type * as Skills from '../../src/skills.js';
import type * as Stats from '../../src/stats.js';
import type * as StepFileKinds from '../../src/step-file-kinds.js';
import type * as TicketHistory from '../../src/ticket-history.js';
import type * as WatcherProposalRecords from '../../src/watcher-proposals.js';
import type * as WatcherRecords from '../../src/watcher-records.js';
import type * as WorkflowConfirmation from '../../src/workflow-confirmation.js';
import type * as WorkflowFileEdit from '../../src/workflow-file-edit.js';
import type * as WorkflowOverlay from '../../src/workflow-overlay.js';
import type * as Worklog from '../../src/worklog.js';
import type * as WorklogStore from '../../src/worklog-store.js';

// The page types with no server value to check against, each with why.
export const PAGE_ONLY = [
  ['QueuedRow', 'a TicketRow the page has found in the run queue (queue_position not null); the server sends TicketRow'],
  ['ActionResult', 'the POST routes answer a different result per action (POST_ROUTES call: Promise<unknown>); no single server type'],
] as const;

// The fields the server types unknown and the page reads as a narrower type, each with why. Only a
// field named here is narrowed (Narrow): its server type is taken as the page's for the
// assignability check, and its key is still checked. A server unknown the page reads as anything
// narrower and that is not listed here fails its check.
export const NARROWED = [
  ['JobStop.items', 'stopOf sends unknown[]: the suggestions, the ledger entries or the gate items, by the stop code'],
] as const;

// The page types that differ from the server's and cannot be corrected without a change to the page
// code (web/*.ts): not checked until a follow-up ticket, each with the difference.
export const KNOWN_DRIFT = [] as const;

// --- How a page type is compared with the server's.

// The keys of every member of a union.
type KeysOf<T> = T extends unknown ? keyof T : never;
// The type of the key K in the members of S that have it.
type At<S, K> = S extends unknown ? (K extends keyof S ? S[K] : never) : never;
// The members of the server's S that a member P of a page union stands for: those assignable to it
// (a discriminated union's member of the same tag), else every object member of S.
type Matching<P, S> = [Extract<S, P>] extends [never] ? Extract<S, object> : Extract<S, P>;
// The element type of the arrays of S.
type ElementOf<S> = S extends readonly (infer E)[] ? E : never;

// The paths the page type P claims and the server's S does not hold, at any depth: through arrays,
// nullable fields and the members of unions, a key the server lacks, types any (which every check
// would pass) or types unknown where the page reads something narrower (a field not in NARROWED),
// and a NARROWED field the server does not type unknown (NotUnknown).
// A page index signature (Record<string, …>) claims no key, nor does a key typed undefined
// (`verdict?: undefined`: the key is absent from that member).
type Unheld<P, S, Path extends string> = IsAny<S> extends true
  ? `${Path} (any on the server)`
  : [S] extends [NotUnknown]
    ? `${Path} (in NARROWED, but not unknown or unknown[] on the server)`
  : unknown extends S
    ? (unknown extends P ? never : `${Path} (unknown on the server, not in NARROWED)`)
    : P extends readonly (infer PE)[]
      ? Unheld<PE, ElementOf<S>, `${Path}[]`>
      : P extends object
        ? {
          [K in keyof P & string]-?: string extends K
            ? never
            : [P[K]] extends [undefined]
              ? never
              : K extends KeysOf<Matching<P, S>>
                ? Unheld<P[K], At<Matching<P, S>, K>, `${Path}.${K}`>
                : `${Path}.${K}`;
        }[keyof P & string]
        : never;

// Whether T is any.
type IsAny<T> = 0 extends 1 & T ? true : false;

// The page's object type P against the server's S: true, or what differs.
type Copy<P, S> = [Unheld<P, S, ''>] extends [never]
  ? ([S] extends [P] ? true : 'the server type is not assignable to it')
  : `page keys the server lacks or types any or unknown: ${Unheld<P, S, ''>}`;

// The page's string union P against the server's S: both ways.
type Same<P, S> = IsAny<S> extends true ? 'the server type is any' : [P] extends [S] ? ([S] extends [P] ? true : 'it lacks server members') : 'it has members the server lacks';

// Whether the server's T is unknown or an array of unknown, the only types NARROWED may narrow.
type UnknownOrArray<T> = IsAny<T> extends true ? false
  : unknown extends T ? true
    : [T] extends [readonly (infer E)[]] ? (unknown extends E ? (IsAny<E> extends true ? false : true) : false) : false;

// What Narrow puts in a NARROWED field the server types as something else: Unheld names its path.
interface NotUnknown {
  readonly 'in NARROWED, but not unknown on the server': true;
}

// The server's object S with its field K typed as the page type's (P[K]) when NARROWED lists
// "<Name>.<K>" and the server types it unknown or unknown[]; a listed field of any other server
// type becomes NotUnknown, which fails the check naming it; an unlisted field stays as it is, so an
// unknown there fails the check too.
type Narrow<S, P, Name extends string, K extends keyof S & keyof P & string> =
  `${Name}.${K}` extends (typeof NARROWED)[number][0]
    ? Omit<S, K> & { [F in K]: UnknownOrArray<S[K]> extends true ? P[K] : NotUnknown }
    : S;

// --- The server's values.

type ServerJobs = Awaited<ReturnType<typeof Dashboard.jobsPayload>>;
// A job of the jobs payload, its stop's items as the page reads them (NARROWED: JobStop.items).
type ServerJobStop = Narrow<NonNullable<ServerJobs['jobs'][number]['stop']>, JobStop, 'JobStop', 'items'>;
type ServerJobRow = Omit<ServerJobs['jobs'][number], 'stop'> & { stop: ServerJobStop | null };
// A NARROWED field the server types as something other than unknown fails its check: here the stop's
// items retyped to string[].
// @ts-expect-error the check fails naming .items (in NARROWED, but not unknown or unknown[] on the server)
export const narrowedNotUnknown: Copy<JobStop, Narrow<{ items: string[]; saves_lines: number | null }, JobStop, 'JobStop', 'items'>> = true;
type ServerDetail = Awaited<ReturnType<typeof Dashboard.jobDetail>>;
type ServerIteration = ServerDetail['iterations'][number];
type ServerReview = NonNullable<ServerIteration['review']>;
type ServerSimplify = NonNullable<ServerIteration['simplify']>;
type ServerActions = Dashboard.DashboardActions;
type ServerMrView = NonNullable<Awaited<ReturnType<ServerActions['mergeRequestView']>>>;
type ServerCheckView = Awaited<ReturnType<Dashboard.DashboardChecks['view']>>;
type ServerTickets = Awaited<ReturnType<typeof Dashboard.ticketsPayload>>;
type ServerTicketRow = ServerTickets['tickets'][number];
type ServerTicketEntry = Awaited<ReturnType<typeof Dashboard.ticketEntry>>;
type ServerWorkspaces = Awaited<ReturnType<typeof Dashboard.workspacesPayload>>;
type ServerPlan = ReturnType<typeof Dashboard.planOf>;
type ServerStreamEntry = Awaited<ReturnType<typeof JobStream.lineEntries>>[number];
type ServerDigests = Awaited<ReturnType<Dashboard.DashboardDigests['list']>>;
type ServerDigest = NonNullable<Awaited<ReturnType<Dashboard.DashboardDigests['read']>>>;
type ServerDigestWorkspace = ServerDigest['workspaces'][number];
type ServerDigestGit = NonNullable<ServerDigestWorkspace['git']>;
type ServerDigestOutput = NonNullable<ServerDigest['output']>;
type ServerStats = Awaited<ReturnType<Stats.Stats['compute']>>;
type ServerGoals = Awaited<ReturnType<Goals.Goals['compute']>>;
type ServerGoalsTicket = ServerGoals['weeks'][number]['tickets'][number];
type ServerWorkflowList = Awaited<ReturnType<typeof DashboardWorkflowCatalog.workflowList>>;
type ServerWorkflowView = NonNullable<Awaited<ReturnType<typeof DashboardWorkflow.readWorkflowView>>>;
type ServerWorkflowFile = NonNullable<Awaited<ReturnType<typeof DashboardWorkflow.readWorkflowFile>>>;
type ServerWorkflowSelection = NonNullable<ServerWorkflowView['selection']>;
type ServerWorkflowOk = Extract<ServerWorkflowSelection, { state: 'ok' }>;

// The payloads startDashboard builds in place, from the server types of their parts: api/jobs and
// the stream's jobs events add remote to jobsPayload (jobsOf, sendChange); the stream's tickets
// event adds changed to ticketsPayload (sendChange); a page of the Stream (streamPage), the
// entries event (its line and lineEntries) and the planned ticket page (ticketPage).
type ServerJobsPayload = { jobs: ServerJobRow[]; landings: ServerJobs['landings']; remote: boolean };
type ServerTicketsPayload = ServerTickets & { changed?: Array<{ workspace: string; ticket: string }> };
type ServerStreamPage = { entries: ServerStreamEntry[]; next: number; end: boolean };
type ServerStreamLine = { line: number; entries: Awaited<ReturnType<typeof JobStream.lineEntries>> };
type ServerTicketPage = {
  ticket: ServerTicketEntry;
  task: Pick<Awaited<ReturnType<Dashboard.DashboardSetup['taskFile']>>, 'text' | 'sha256' | 'mtime'> & { jira_source: ReturnType<typeof JiraPlan.jiraSourceOf> };
  check_automatic: Awaited<ReturnType<Dashboard.DashboardAutoChecks['automatic']>>;
  plan: ServerPlan;
  check: ServerCheckView | null;
  check_rounds: number;
  check_usd: number;
  check_usd_complete: boolean;
  check_round_list: DashboardReads.CheckRound[];
  history: Awaited<ReturnType<TicketHistory.TicketHistory['timeline']>>;
  plan_approved_at: NonNullable<Awaited<ReturnType<TicketHistory.TicketHistory['approvedAt']>>> | null;
  queue: null;
  planner_session: ReturnType<typeof Dashboard.plannerSessionView>;
  prototypes: Prototypes.PrototypeEntry[];
};

// --- The checks: one per page type, named after it.

export interface Checks {
  JobState: Same<JobState, ServerJobRow['state']>;
  OnLimitRule: Same<OnLimitRule, NonNullable<ServerTickets['queue']>['on_limit']>;
  HandoffMode: Same<HandoffMode, ServerWorkspaces['handoff_default']>;
  PlanningSource: Same<PlanningSource, WorkflowSchema.PlanningSource>;
  JiraPoints: Copy<JiraPoints, IssueImport.JiraPoints>;
  RefreshedPlan: Copy<RefreshedPlan, SetupTicket.RefreshedPlan>;
  PauseStep: Same<PauseStep, NonNullable<NonNullable<ServerJobRow['paused']>['step']>>;
  StopKind: Same<StopKind, NonNullable<ServerJobRow['stop_kind']>>;
  StopGroup: Same<StopGroup, NonNullable<ServerJobRow['stop_group']>>;
  JobSummary: Copy<JobSummary, ServerDetail['job']>;
  JobPlanner: Copy<JobPlanner, ServerDetail['job']['planner']>;
  JobRow: Copy<JobRow, ServerJobRow>;
  JobMr: Copy<JobMr, NonNullable<ServerJobRow['mr']>>;
  ProgressPhase: Same<ProgressPhase, NonNullable<ServerJobRow['progress']>['phase']>;
  JobProgress: Copy<JobProgress, NonNullable<ServerJobRow['progress']>>;
  ShownAction: Copy<ShownAction, ServerJobRow['actions'][number]>;
  JobsPayload: Copy<JobsPayload, ServerJobsPayload>;
  JobStop: Copy<JobStop, ServerJobStop>;
  ReviewItem: Copy<ReviewItem, Exclude<ServerReview, { error: string }>['items'][number]>;
  ReviewRecord: Copy<ReviewRecord, ServerReview>;
  GateRecord: Copy<GateRecord, NonNullable<ServerIteration['gate']>>;
  GateOverride: Copy<GateOverride, NonNullable<ServerIteration['gate_override']>>;
  Suggestion: Copy<Suggestion, Exclude<ServerSimplify, { error: string }>['suggestions'][number]>;
  SimplifyRecord: Copy<SimplifyRecord, ServerSimplify>;
  IterationRow: Copy<IterationRow, ServerIteration>;
  LedgerEntry: Copy<LedgerEntry, ServerDetail['ledger'][number]>;
  StopFindings: Copy<StopFindings, NonNullable<ServerDetail['stop_findings']>>;
  ExplanationRecord: Copy<ExplanationRecord, NonNullable<ServerDetail['explanation']>>;
  RoundCause: Same<RoundCause, NonNullable<ServerDetail['round_causes']>['rounds'][number]['cause']>;
  CauseNote: Same<CauseNote, NonNullable<NonNullable<ServerDetail['round_causes']>['rounds'][number]['note']>>;
  RoundCost: Copy<RoundCost, NonNullable<NonNullable<ServerDetail['round_causes']>['before']>>;
  StopWait: Copy<StopWait, NonNullable<ServerDetail['round_causes']>['stops'][number]>;
  RoundCauses: Copy<RoundCauses, NonNullable<ServerDetail['round_causes']>>;
  WatcherClaim: Copy<WatcherClaim, NonNullable<ServerDetail['watcher']>['claims'][number]>;
  WatcherShown: Copy<WatcherShown, NonNullable<ServerDetail['watcher']>>;
  WatcherReading: Copy<WatcherReading, WatcherRecords.WatcherView['readings'][number]>;
  WatcherProof: Copy<WatcherProof, WatcherProposalRecords.ShownProof>;
  WatcherProposal: Copy<WatcherProposal, WatcherProposalRecords.ShownProposal>;
  WatcherAnswered: Copy<WatcherAnswered, WatcherProposalRecords.ShownAnswer>;
  WatcherProposals: Copy<WatcherProposals, WatcherProposalRecords.ShownProposals>;
  WatcherPayload: Copy<WatcherPayload, WatcherProposalRecords.WatcherAnswer>;
  JobDetail: Copy<JobDetail, ServerDetail>;
  OwnStepsView: Copy<OwnStepsView, NonNullable<ServerDetail['own_steps']>>;
  OwnStepView: Copy<OwnStepView, NonNullable<ServerDetail['own_steps']>['steps'][number]>;
  OwnStepSummary: Copy<OwnStepSummary, NonNullable<ServerJobRow['own_step']>>;
  OwnWorkflowView: Copy<OwnWorkflowView, NonNullable<ServerDetail['job']['own_workflow']>>;
  LastReviewView: Copy<LastReviewView, NonNullable<ServerDetail['last_review']>>;
  LastReviewComment: Copy<LastReviewComment, NonNullable<ServerDetail['last_review']>['comments'][number]>;
  ReviewResultStep: Same<ReviewResultStep, NonNullable<ServerDetail['review_results']>[number]['step']>;
  VisualFactsRow: Copy<VisualFactsRow, NonNullable<NonNullable<ServerDetail['review_results']>[number]['visual']>>;
  StepFileInfo: Copy<StepFileInfo, StepFileKinds.StepFileInfo>;
  VisualVerdictRow: Copy<VisualVerdictRow, NonNullable<ServerDetail['visual_judgement']>['verdicts'][string]>;
  MergeRequestStatus: Copy<MergeRequestStatus, NonNullable<Awaited<ReturnType<ServerActions['mergeRequestStatus']>>['status']>>;
  CheckOutput: Copy<CheckOutput, NonNullable<NonNullable<ServerCheckView['check']>['output']>>;
  CheckView: Copy<CheckView, ServerCheckView>;
  PointsProposal: Copy<PointsProposal, NonNullable<ServerCheckView['points_proposal']>>;
  ChangesIndex: Copy<ChangesIndex, Awaited<ReturnType<Changes.Changes['index']>>>;
  ListedFile: Copy<ListedFile, NonNullable<Awaited<ReturnType<Changes.Changes['files']>>>['files'][number]>;
  ChangesList: Copy<ChangesList, NonNullable<Awaited<ReturnType<Changes.Changes['files']>>>>;
  FileVersion: Copy<FileVersion, NonNullable<Awaited<ReturnType<Changes.Changes['file']>>>>;
  MrView: Copy<MrView, ServerMrView>;
  MrProblem: Copy<MrProblem, ServerMrView['problems'][number]>;
  StreamWho: Same<StreamWho, ServerStreamEntry['who']>;
  StreamItem: Copy<StreamItem, NonNullable<Extract<ServerStreamEntry, { t: 'verdict' }>['items']>[number]>;
  StreamEntry: Copy<StreamEntry, ServerStreamEntry>;
  StreamPage: Copy<StreamPage, ServerStreamPage>;
  StreamLine: Copy<StreamLine, ServerStreamLine>;
  TicketEntry: Copy<TicketEntry, ServerTicketEntry>;
  TicketRow: Copy<TicketRow, ServerTicketRow>;
  TicketOwner: Same<TicketOwner, ServerTicketEntry['owner']>;
  CheckSummary: Copy<CheckSummary, NonNullable<ServerTicketRow['check']>>;
  DependencyState: Same<DependencyState, ServerTicketRow['lands_after'][number]['state']>;
  DependencyRow: Copy<DependencyRow, ServerTicketRow['lands_after'][number]>;
  JobDependencies: Copy<JobDependencies, ServerTickets['job_lands_after'][number]>;
  ChainState: Same<ChainState, ServerTickets['chains'][number]['parts'][number]['state']>;
  ChainPart: Copy<ChainPart, ServerTickets['chains'][number]['parts'][number]>;
  ChainRow: Copy<ChainRow, ServerTickets['chains'][number]>;
  ArchivedRow: Copy<ArchivedRow, ServerTickets['archived'][number]>;
  LandingRow: Copy<LandingRow, ServerJobs['landings'][number]>;
  CheckProof: Same<CheckProof, DashboardDelivery.CheckProof>;
  LandingStep: Copy<LandingStep, DashboardDelivery.LandingStep>;
  DeliveryView: Copy<DeliveryView, ServerDetail['delivery']>;
  WorkflowConfirmationView: Copy<WorkflowConfirmationView, NonNullable<ServerDetail['workflow_confirmation']>>;
  WorkflowDecisionBatchView: Copy<WorkflowDecisionBatchView, WorkflowConfirmation.WorkflowDecisionBatchView>;
  WorkflowDecisionBatchReceipt: Copy<WorkflowDecisionBatchReceipt, WorkflowConfirmation.WorkflowDecisionBatchReceipt>;
  ArchivedMrView: Copy<ArchivedMrView, NonNullable<Awaited<ReturnType<typeof DashboardReads.archivedMrView>>>>;
  ArchivedResultsView: Copy<ArchivedResultsView, NonNullable<Awaited<ReturnType<typeof DashboardArchives.archivedResults>>>>;
  ArchivedStep: Copy<ArchivedStep, DashboardArchives.ArchivedStep>;
  ArchivedResult: Copy<ArchivedResult, DashboardArchives.ArchivedResult>;
  MessageView: Copy<MessageView, Exclude<NonNullable<NonNullable<Awaited<ReturnType<typeof DashboardReads.archivedMrView>>>['messages']>, string>[number]>;
  MessageHistoryItem: Copy<MessageHistoryItem, NonNullable<ServerWorkflowView['last_messages']>[string][number]>;
  LandingSearch: Copy<LandingSearch, Awaited<ReturnType<DashboardLandings.Landings['search']>>>;
  WorkspaceRow: Copy<WorkspaceRow, ServerWorkspaces['workspaces'][number]>;
  QueueView: Copy<QueueView, NonNullable<ServerTickets['queue']>>;
  DigestSettings: Copy<DigestSettings, ServerWorkspaces['digest']>;
  WorkspacesPayload: Copy<WorkspacesPayload, ServerWorkspaces>;
  TicketsPayload: Copy<TicketsPayload, ServerTicketsPayload>;
  TicketPage: Copy<TicketPage, ServerTicketPage>;
  CheckRound: Copy<CheckRound, DashboardReads.CheckRound>;
  TicketPlan: Copy<TicketPlan, ServerPlan>;
  PlanDependency: Copy<PlanDependency, ServerPlan['waits_for'][number]>;
  TimelineKind: Same<TimelineKind, TicketHistory.TimelineKind>;
  TimelineEntry: Copy<TimelineEntry, TicketHistory.TimelineEntry>;
  PlannerSessionView: Copy<PlannerSessionView, NonNullable<ReturnType<typeof Dashboard.plannerSessionView>>>;
  PrototypeEntry: Copy<PrototypeEntry, Prototypes.PrototypeEntry>;
  DigestList: Copy<DigestList, ServerDigests>;
  DigestSummary: Copy<DigestSummary, ServerDigests['digests'][number]>;
  DigestRecord: Copy<DigestRecord, ServerDigest>;
  DigestWorkspace: Copy<DigestWorkspace, ServerDigestWorkspace>;
  DigestGit: Copy<DigestGit, ServerDigestGit>;
  DigestLanded: Copy<DigestLanded, ServerDigestGit['landed'][number]>;
  DigestBranch: Copy<DigestBranch, ServerDigestGit['branches'][number]>;
  DigestDailySource: Copy<DigestDailySource, ServerDigest['daily_sources'][number]>;
  DigestOutput: Copy<DigestOutput, ServerDigestOutput>;
  DigestCross: Copy<DigestCross, ServerDigestOutput['cross_repo'][number]>;
  DigestDaily: Copy<DigestDaily, ServerDigestOutput['dailies'][number]>;
  DigestItem: Copy<DigestItem, ServerDigestOutput['dailies'][number]['today_done'][number]>;
  DigestText: Copy<DigestText, ServerDigestOutput['repos'][number]['headline']>;
  DigestInProgress: Copy<DigestInProgress, ServerDigest['in_progress'][number]>;
  StatsRole: Same<StatsRole, ServerStats['roles'][number]['role']>;
  StatsCostRole: Same<StatsCostRole, keyof ServerStats['days_rows'][number]['cost']>;
  StatsFindings: Copy<StatsFindings, ServerStats['stages'][number]['findings']>;
  StatsClaudeTokens: Copy<StatsClaudeTokens, Exclude<NonNullable<ServerStats['roles'][number]['tokens']>, ServerStats['totals']['codex_tokens']>>;
  StatsGateTokens: Copy<StatsGateTokens, ServerStats['totals']['codex_tokens']>;
  StatsDayRow: Copy<StatsDayRow, ServerStats['days_rows'][number]>;
  StatsRoleRow: Copy<StatsRoleRow, ServerStats['roles'][number]>;
  StatsWorkspaceRow: Copy<StatsWorkspaceRow, ServerStats['by_workspace'][number]>;
  StatsStageRow: Copy<StatsStageRow, ServerStats['stages'][number]>;
  StatsTaskCheckModeRow: Copy<StatsTaskCheckModeRow, ServerStats['task_check_modes'][number]>;
  StatsSecondOpinion: Copy<StatsSecondOpinion, ServerStats['second_opinion']['codex_after_claude']>;
  StatsArmRow: Copy<StatsArmRow, ServerStats['arms'][number]>;
  StatsFixSessionArmRow: Copy<StatsFixSessionArmRow, ServerStats['arms_fix_session'][number]>;
  StatsFindingsChecklistArmRow: Copy<StatsFindingsChecklistArmRow, ServerStats['arms_findings_checklist'][number]>;
  StatsJobRow: Copy<StatsJobRow, ServerStats['jobs'][number]>;
  StatsTarget: Copy<StatsTarget, NonNullable<ServerStats['warnings'][number]['target']>>;
  StatsCompletedRuns: Copy<StatsCompletedRuns, NonNullable<ServerStats['completed_runs']>>;
  StatsReviewCheckRow: Copy<StatsReviewCheckRow, ServerStats['reviews_and_checks'][number]>;
  StatsPayload: Copy<StatsPayload, ServerStats>;
  GoalsMeasure: Copy<GoalsMeasure, ServerGoalsTicket['claude_usd']>;
  GoalsActions: Copy<GoalsActions, ServerGoalsTicket['actions']>;
  GoalsTicket: Copy<GoalsTicket, ServerGoalsTicket>;
  GoalsResponseSource: Copy<GoalsResponseSource, ServerGoalsTicket['question_responses']['implementer']>;
  GoalsResponses: Copy<GoalsResponses, ServerGoalsTicket['question_responses']>;
  GoalsWeekResponseSource: Copy<GoalsWeekResponseSource, ServerGoals['weeks'][number]['question_responses']['coordinator']>;
  GoalsWeekResponses: Copy<GoalsWeekResponses, ServerGoals['weeks'][number]['question_responses']>;
  GoalsSeries: Copy<GoalsSeries, ServerGoals['weeks'][number]['claude_usd']>;
  GoalsIntervalSeries: Copy<GoalsIntervalSeries, ServerGoals['weeks'][number]['to_merge']>;
  GoalsWeek: Copy<GoalsWeek, ServerGoals['weeks'][number]>;
  GoalsHumanFindings: Copy<GoalsHumanFindings, ServerGoals['weeks'][number]['human_mr_findings']>;
  GoalsLinkedBugs: Copy<GoalsLinkedBugs, ServerGoals['weeks'][number]['recorded_linked_bugs']>;
  GoalsTicketRef: Copy<GoalsTicketRef, ServerGoals['coverage']['undated'][number]>;
  GoalsGroupWeek: Copy<GoalsGroupWeek, ServerGoals['overview']['weeks'][number]['factory']>;
  GoalsOverviewWeek: Copy<GoalsOverviewWeek, ServerGoals['overview']['weeks'][number]>;
  GoalsOverview: Copy<GoalsOverview, ServerGoals['overview']>;
  GoalsPayload: Copy<GoalsPayload, ServerGoals>;
  BudgetCalibrationRow: Copy<BudgetCalibrationRow, NonNullable<ServerGoals['budget_calibration']>['rows'][number]>;
  BudgetCalibration: Copy<BudgetCalibration, NonNullable<ServerGoals['budget_calibration']>>;
  WorkflowViewSource: Same<WorkflowViewSource, DashboardWorkflow.WorkflowViewSource>;
  WorkflowViewSettingsFile: Same<WorkflowViewSettingsFile, DashboardWorkflow.WorkflowViewSettingsFile>;
  WorkflowViewFile: Same<WorkflowViewFile, DashboardWorkflow.WorkflowViewFile>;
  WorkflowViewFrom: Same<WorkflowViewFrom, DashboardWorkflow.WorkflowViewFrom>;
  WorkflowViewStep: Copy<WorkflowViewStep, Extract<ServerWorkflowOk['nodes'][number], { type: 'step' }>>;
  WorkflowViewGroup: Copy<WorkflowViewGroup, Extract<ServerWorkflowOk['nodes'][number], { type: 'group' }>>;
  WorkflowViewNode: Copy<WorkflowViewNode, ServerWorkflowOk['nodes'][number]>;
  WorkflowViewTransition: Copy<WorkflowViewTransition, ServerWorkflowOk['transitions'][number]>;
  WorkflowViewSetting: Copy<WorkflowViewSetting, ServerWorkflowOk['settings'][number]>;
  WorkflowViewLimits: Copy<WorkflowViewLimits, ServerWorkflowOk['limits']>;
  WorkflowViewPlanning: Copy<WorkflowViewPlanning, NonNullable<ServerWorkflowOk['planning']>>;
  WorkflowViewLanding: Copy<WorkflowViewLanding, NonNullable<ServerWorkflowOk['landing']>>;
  WorkflowViewPlanningStage: Copy<WorkflowViewPlanningStage, NonNullable<ServerWorkflowOk['planning']>['stages'][number]>;
  WorkflowViewCheckPolicy: Copy<WorkflowViewCheckPolicy, NonNullable<NonNullable<ServerWorkflowOk['planning']>['stages'][number]['policy']>>;
  WorkflowViewPolicyValue: Copy<WorkflowViewPolicyValue, NonNullable<NonNullable<ServerWorkflowOk['planning']>['stages'][number]['policy']>['enabled']>;
  WorkflowViewRevisionSource: Same<WorkflowViewRevisionSource, DashboardWorkflow.WorkflowViewRevisionSource>;
  WorkflowViewRevisionPolicy: Copy<WorkflowViewRevisionPolicy, NonNullable<NonNullable<ServerWorkflowOk['planning']>['stages'][number]['revision_policy']>>;
  WorkflowViewPlace: Copy<WorkflowViewPlace, NonNullable<ServerWorkflowOk['own_step_places']>[number]>;
  WorkflowViewDiagnostic: Copy<WorkflowViewDiagnostic, Extract<ServerWorkflowSelection, { state: 'invalid' }>['diagnostic']>;
  WorkflowViewSelection: Copy<WorkflowViewSelection, ServerWorkflowSelection>;
  TicketWorkflowChoice: Copy<TicketWorkflowChoice, NonNullable<ServerWorkflowView['ticket_workflows']>[number]>;
  WorkflowListRow: Copy<WorkflowListRow, NonNullable<ServerWorkflowList['workspaces'][number]['rows']>[number]>;
  WorkflowListPayload: Copy<WorkflowListPayload, ServerWorkflowList>;
  WorkflowViewPayload: Copy<WorkflowViewPayload, ServerWorkflowView>;
  WorkflowFilePayload: Copy<WorkflowFilePayload, Exclude<ServerWorkflowFile, { default: true }>>;
  WorkflowFileDefault: Copy<WorkflowFileDefault, Extract<ServerWorkflowFile, { default: true; saved_text: unknown }>>;
  WorkflowFileAnswer: Copy<WorkflowFileAnswer, ServerWorkflowFile>;
  WorkflowFileDiagnostic: Copy<WorkflowFileDiagnostic, Extract<Awaited<ReturnType<typeof WorkflowFileEdit.checkWorkflowFile>>, { valid: false }>['diagnostic']>;
  WorkflowFileCheck: Copy<WorkflowFileCheck, Awaited<ReturnType<typeof WorkflowFileEdit.checkWorkflowFile>>>;
  WorkflowFileSaved: Copy<WorkflowFileSaved, Awaited<ReturnType<typeof WorkflowFileEdit.saveWorkflowFile>>>;
  WorkflowFileMoved: Copy<WorkflowFileMoved, Awaited<ReturnType<typeof WorkflowFileEdit.deleteWorkflowFile | typeof WorkflowFileEdit.restoreWorkflowFile>>>;
  WorkflowOverlaySource: Copy<WorkflowOverlaySource, Awaited<ReturnType<typeof WorkflowOverlay.openWorkflowOverlay>>>;
  WorkflowOverlayDiagnostic: Copy<WorkflowOverlayDiagnostic, WorkflowOverlay.OverlayDiagnostic>;
  WorkflowOverlayPreview: Copy<WorkflowOverlayPreview, Awaited<ReturnType<typeof WorkflowOverlay.previewWorkflowOverlay>>>;
  WorkflowOverlaySaved: Copy<WorkflowOverlaySaved, Awaited<ReturnType<typeof WorkflowOverlay.saveWorkflowOverlay>>>;
  WorkflowDefaultSaved: Copy<WorkflowDefaultSaved, Awaited<ReturnType<typeof WorkflowOverlay.setWorkflowDefault>>>;
  HealthStatus: Same<HealthStatus, ReturnType<Dashboard.DashboardHealth['list']>[number]['status']>;
  HealthCheck: Copy<HealthCheck, ReturnType<Dashboard.DashboardHealth['list']>[number]>;
  SkillRow: Copy<SkillRow, Skills.InstalledSkill>;
  SkillPlace: Copy<SkillPlace, SkillUses.SkillPlace>;
  SkillUse: Copy<SkillUse, SkillUses.SkillUse>;
  SkillsPayload: Copy<SkillsPayload, ReturnType<typeof SkillUses.skillsForClients>>;
  CoordinatorOverride: Same<CoordinatorOverride, CoordinatorSkills.SkillOverride>;
  CoordinatorColumn: Copy<CoordinatorColumn, CoordinatorSkills.CoordinatorColumn>;
  SkillText: Copy<SkillText, Awaited<ReturnType<typeof Skills.skillText>>>;
  KindCheck: Same<KindCheck, FindingsKinds.WorkspaceKinds['kinds'][number]['check']>;
  RecurringKind: Copy<RecurringKind, FindingsKinds.WorkspaceKinds['kinds'][number]>;
  WorkspaceKinds: Copy<WorkspaceKinds, Awaited<ReturnType<typeof FindingsKinds.kindsForClients>>[number]>;
  CoordinatorQuestion: Copy<CoordinatorQuestion, Coordinator.CoordinatorQuestion>;
  CoordinatorState: Copy<CoordinatorState, Awaited<ReturnType<typeof DashboardReads.coordinatorView>>>;
  WorklogDayState: Same<WorklogDayState, WorklogStore.DayState>;
  WorklogDismissReason: Same<WorklogDismissReason, WorklogStore.DismissReason>;
  WorklogRowAction: Same<WorklogRowAction, WorklogStore.RowAction>;
  WorklogRowKind: Same<WorklogRowKind, WorklogStore.Row['kind']>;
  WorklogSettingsView: Copy<WorklogSettingsView, Worklog.WorklogSettingsView>;
  WorklogDaySummary: Copy<WorklogDaySummary, Worklog.DaySummary>;
  WorklogRunning: Copy<WorklogRunning, NonNullable<Worklog.WorklogList['running']>>;
  WorklogList: Copy<WorklogList, Awaited<ReturnType<Worklog.Worklog['list']>>>;
  WorklogJira: Copy<WorklogJira, NonNullable<WorklogStore.Row['jira']>>;
  WorklogRowFields: Copy<WorklogRowFields, WorklogStore.Row>;
  WorklogRow: Copy<WorklogRow, WorklogStore.DayView['rows'][number]>;
  WorklogLeftOut: Copy<WorklogLeftOut, WorklogStore.LeftOut>;
  WorklogMeeting: Copy<WorklogMeeting, WorklogStore.Proposal['meetings'][number]>;
  WorklogCorrection: Copy<WorklogCorrection, WorklogStore.Day['corrections'][number]>;
  WorklogDay: Copy<WorklogDay, Awaited<ReturnType<Worklog.Worklog['show']>>>;
}

// Whether A and B are the same type exactly (neither wider nor narrower, undefined counted).
type Exact<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
// The ready-to-test hand-over the page reads is exactly what the reader returns, absent included.
export const readyToTestExact: Exact<Awaited<ReturnType<typeof ReadyToTest.readReadyToTest>>, JobDetail['ready_to_test']> = true;

// What the page reads of Archive's answer, the part of ActionResult that one server type gives.
export const archiveAnswer: Copy<Pick<ActionResult, 'archived' | 'branch' | 'completed' | 'completion_note'>, ExecutionDto.Retired> = true;

// true when every check passes, else each failure as "<page type>: <what differs>".
type Verdict<F> = [F] extends [never] ? true : F;

// Fails to compile unless every check passes; the error names each failure.
export const allPass: Verdict<{ [K in keyof Checks]: Checks[K] extends true ? never : `${K}: ${Checks[K] & string}` }[keyof Checks]> = true;

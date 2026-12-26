// workflow-landing.js, the dashboard's script right after workflow-planning.js (DASHBOARD_SCRIPTS in
// src/dashboard.ts), built from web/workflow-landing.ts into dist/web/: the part of the Workflow page's
// rail after the job, where the projection has one (landing): the line "Done", then "After the job" with
// the template's stages, drawn as the planning's are, and the workspace's messages after the merge, each a
// row of its own right after Merge in the order of the file. A message says where it goes by the name of
// a line of the settings files; whether an address stands there comes with the page's read (wf.addresses), and of a
// name that read did not have, as in a text that is not saved, the page says nothing. Nor does it of the last
// results (wf.lastMessages) of a message that the read did not have. Also the details of a
// message, and the words of a stage's that differ from the planning's. The rows have no controls: a message
// is changed in the YAML. Every string of the answer is set as text. A classic script, loaded in order with
// defer, sharing the page's globals with the others. This file has no import or export on purpose: the
// compiler keeps it a script, so its top-level names stay the page's globals.
'use strict';

type WlMessage = WorkflowViewLanding['messages'][number];

// The stage that the messages stand after (MERGE_STAGE in src/workflow-schema.ts).
const WL_MERGE = 'merge';
// The key of a stage after the job, as the planning's are "plan:<id>"; a message's is its ID alone.
const wlKey = (id: string): string => `after_job:${id}`;

const wlMessages = (shown: WfShown): WlMessage[] => shown.landing?.messages ?? [];
// Whether a stage is one after the job, not one of the planning.
const wlIsStage = (shown: WfShown, stage: WorkflowViewPlanningStage): boolean => shown.landing?.stages.includes(stage) === true;
// The IDs that the part after the job takes.
const wlIds = (shown: WfShown): string[] => [...shown.landing?.stages ?? [], ...wlMessages(shown)].map(({ id }) => id);

// Whether the settings files have an address under a name; undefined where the page's read did not look for it.
const wlAddress = (name: string): boolean | undefined => (Object.hasOwn(wf.addresses, name) ? wf.addresses[name] : undefined);

// What a key selects of this part: a stage by "after_job:<id>" or a message by its ID.
function wlFind(shown: WfShown, key: string): WfFound | undefined {
  const stage = shown.landing?.stages.find(({ id }) => wlKey(id) === key);
  const message = wlMessages(shown).find(({ id }) => id === key);
  return stage !== undefined ? { kind: 'stage', stage } : message !== undefined ? { kind: 'message', message } : undefined;
}

// When Merge runs, on the rail and in "Where you act": the template says it with the setting's name,
// which stands in the details alone.
const WL_MERGE_WHEN = 'by you, with the Merge button or at your Git host; by the factory itself where the workspace lets it';

function wlStageRow(stage: WorkflowViewPlanningStage): WpRow {
  return {
    key: wlKey(stage.id), id: stage.id, name: stage.label, when: stage.id === WL_MERGE ? WL_MERGE_WHEN : stage.when, does: stage.does, join: null, actors: wpStageActors(stage),
    shape: stage.optional ? 'optional' : stage.user ? 'ring' : 'fill', disabled: false, line: [], parts: [], cards: [], subs: [],
  };
}

// A message's row, with its text in the settings line; one without an address looks as a step that is off.
function wlMessageRow({ id, to, text }: WlMessage): WpRow {
  return {
    key: id, id, name: wpHuman(id), when: 'right after the merge', does: 'Sends a message to the configured address.', join: null, actors: [WP_FACTORY],
    shape: 'fill', disabled: wlAddress(to) === false, off: 'no address', line: [wpPlain('Text', text)], parts: [], cards: [], subs: [],
  };
}

// The rows after the job: the stages in their order, the messages right after Merge.
const wlRows = (shown: WfShown): WpRow[] => (shown.landing?.stages ?? []).flatMap((stage) => [wlStageRow(stage), ...(stage.id === WL_MERGE ? wlMessages(shown).map(wlMessageRow) : [])]);

// The part on the rail after the job; nothing where the projection has none.
const wlBand = (shown: WfShown, onSelect: WpSelect): HTMLElement[] => (shown.landing === undefined ? []
  : [wpGate('Done', 'the job is over; the change is with you'), wpBand('After the job', shown.landing.note, wlRows(shown), [], onSelect)]);

// What a settings file may change on a stage after the job: a message after the merge, which only a
// workspace's own file can hold.
const wlMayChange = (stage: WorkflowViewPlanningStage): string => (stage.id === WL_MERGE && !wpAll() ? 'A message after it, in the workspace\'s own file.' : 'Nothing: what comes after the job is the template\'s.');

// A message's text, its lines as they are written.
const wlText = (text: string): HTMLElement => el('p', 'wl-text', text);

// The last results of a message, each with the way to its run's merge request, or that there are none yet;
// nothing for a message that the page's read has no results field for, as one that is not saved or where the
// archived jobs could not be listed.
function wlLast(workspace: string, id: string): HTMLElement[] {
  const last = wf.lastMessages !== undefined && Object.hasOwn(wf.lastMessages, id) ? wf.lastMessages[id] : undefined;
  if (last === undefined) {
    return [];
  }
  const now = new Date();
  const lines = last.map((result) => {
    const { ticket, run } = result;
    const link = el('a', '', ticket);
    link.href = `#${archivedHash({ workspace, ticket, run })}`;
    link.setAttribute('aria-label', `${ticket}, run started ${localTime(run)}`);
    const line = el('p');
    line.append(link, document.createTextNode(` · ${messageStatusWords(result, now)}`));
    return line;
  });
  return [wfPart('Last messages', ...(lines.length === 0 ? [el('p', 'muted fs12', 'None yet: a result shows here after the next merge.')] : lines))];
}

// The details of a message: when it is sent, its text with a sample of it, where it goes and whether an
// address is there, its last results, what happens when it does not get through, and the file that adds it.
function wlDetails(shown: WfShown, { id, to, text, sample, added_in: file }: WlMessage): HTMLElement[] {
  const purpose = el('p', 'wf-purpose');
  purpose.append(
    el('span', `wp-tag wp-a-${WP_FACTORY.token}`, WP_FACTORY.name),
    document.createTextNode(` Sends this text after every merge in ${shown.workspace}, however the factory learns of it: its own merge, the Merge button, or a merge at your Git host.`),
  );
  const address = wlAddress(to);
  const parts = [
    purpose,
    wfPart('Text', wlText(text), el('p', 'muted fs12', 'It knows {ticket}, {title} and {link}.'), el('p', 'muted fs12', 'Like this:'), wlText(sample)),
    wfPart('Sent to', el('p', '', `the address in ${to}, a line of secrets.env or machine.env`), ...(address === undefined ? []
      : [address ? el('p', 'muted fs12', 'The address is set.') : el('p', 'err-text fs12', `There is no https address under ${to}. Until there is one, nothing is sent: add the line to secrets.env.`)])),
    ...wlLast(shown.workspace, id),
    el('p', '', 'A message that does not get through is tried again after 5 minutes and once more 15 minutes later. Then you are told. The merge stays as it is.'),
    wfFileOrigin(shown, id, file),
  ];
  return wp.ids ? [...parts, wfStepId(id)] : parts;
}

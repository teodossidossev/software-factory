// workflow-landing.js, renders the Workflow rail and details after the job.
// Set message content as text so the browser cannot interpret workspace YAML as markup.
'use strict';

type WlMessage = WorkflowViewLanding['messages'][number];

const WL_MERGE = 'merge';
// Prefix stage keys to keep them distinct from message IDs.
const wlKey = (id: string): string => `after_job:${id}`;

const wlMessages = (shown: WfShown): WlMessage[] => shown.landing?.messages ?? [];
const wlIsStage = (shown: WfShown, stage: WorkflowViewPlanningStage): boolean => shown.landing?.stages.includes(stage) === true;
const wlIds = (shown: WfShown): string[] => [...shown.landing?.stages ?? [], ...wlMessages(shown)].map(({ id }) => id);

// Omit the address status for unchecked names, such as a new name in a draft.
const wlAddress = (name: string): boolean | undefined => (Object.hasOwn(wf.addresses, name) ? wf.addresses[name] : undefined);

function wlFind(shown: WfShown, key: string): WfFound | undefined {
  const stage = shown.landing?.stages.find(({ id }) => wlKey(id) === key);
  const message = wlMessages(shown).find(({ id }) => id === key);
  return stage !== undefined ? { kind: 'stage', stage } : message !== undefined ? { kind: 'message', message } : undefined;
}

// Use plain wording for Merge on the rail so auto_land appears only in details.
const WL_MERGE_WHEN = 'by you, with the Merge button or at your Git host; by the factory itself where the workspace lets it';

function wlStageRow(stage: WorkflowViewPlanningStage): WpRow {
  return {
    key: wlKey(stage.id), id: stage.id, name: stage.label, when: stage.id === WL_MERGE ? WL_MERGE_WHEN : stage.when, does: stage.does, join: null, actors: wpStageActors(stage),
    shape: stage.optional ? 'optional' : stage.user ? 'ring' : 'fill', disabled: false, line: [], parts: [], cards: [], subs: [],
  };
}

function wlMessageRow({ id, to, text }: WlMessage): WpRow {
  return {
    key: id, id, name: wpHuman(id), when: 'right after the merge', does: 'Sends a message to the configured address.', join: null, actors: [WP_FACTORY],
    shape: 'fill', disabled: wlAddress(to) === false, off: 'no address', line: [wpPlain('Text', text)], parts: [], cards: [], subs: [],
  };
}

const wlRows = (shown: WfShown): WpRow[] => (shown.landing?.stages ?? []).flatMap((stage) => [wlStageRow(stage), ...(stage.id === WL_MERGE ? wlMessages(shown).map(wlMessageRow) : [])]);

const wlBand = (shown: WfShown, onSelect: WpSelect): HTMLElement[] => (shown.landing === undefined ? []
  : [wpGate('Done', 'the job is over; the change is with you'), wpBand('After the job', shown.landing.note, wlRows(shown), [], onSelect)]);

// Only the workspace's own YAML can add messages after Merge.
const wlMayChange = (stage: WorkflowViewPlanningStage): string => (stage.id === WL_MERGE && !wpAll() ? 'A message after it, in the workspace\'s own file.' : 'Nothing: what comes after the job is the template\'s.');

const wlText = (text: string): HTMLElement => el('p', 'wl-text', text);

// Show "None yet" only when the server checked the archive for this message and found no attempts.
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

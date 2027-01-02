import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { english } from '@boss/i18n';
import { canSubmitPrompt, event, projectDisplayName, sessionActions, turnCompletion } from '@boss/protocol';

/**
 * The page's logic, and the two properties of its files that are security rather
 * than taste: no inline script (the CSP would refuse it, so it would also be broken)
 * and no API that parses a string as markup, since what the page shows is agent text.
 *
 * `logic.js` is plain JavaScript shipped as is, so it is imported by URL rather than
 * through the compiler.
 */

const logic: any = await import(new URL('../web/logic.js', import.meta.url).href);
// What the page does once it has fetched `/locales/en.json`.
logic.setTranslator(english);
const webFile = (name: string) => readFileSync(new URL(`../web/${name}`, import.meta.url), 'utf8');

describe('shared Session policy on the page', () => {
  it('uses capabilities and archive state for continuation, regardless of creation entry point', () => {
    for (const origin of ['daemon', 'terminal'] as const) {
      for (const prompt of [false, true]) {
        for (const archived_at of [null, 10]) {
          const session = { origin, state: 'settled' as const, controls: { interrupt: true, kill: true, prompt }, archived_at };
          for (const online of [false, true]) {
            assert.equal(logic.canContinue(session, online), canSubmitPrompt(session, online));
            assert.deepEqual(logic.sessionActions(session, online), sessionActions(session, online));
          }
          assert.equal(logic.stateLabel({ ...session, archived_at: null, residency: 'cold' }), 'standing by');
        }
      }
    }
  });

  it('normalizes the same results as the protocol and keeps state-only settlements out of Activity', () => {
    for (const origin of ['daemon', 'terminal'] as const) {
      for (const outcome of ['completed', 'failed', 'interrupted'] as const) {
        const completed = event({ type: 'session.settled', session_id: 's1', summary: 'Answer', completion: true, outcome });
        assert.deepEqual(logic.turnCompletion(completed, origin), turnCompletion(completed, origin));
        const described = logic.describeEvent(completed);
        assert.equal(described.tone, outcome === 'failed' ? 'error' : outcome === 'interrupted' ? 'info' : 'ok');
        assert.equal(described.body, 'Answer');
        assert.doesNotMatch(described.title, /null|undefined|NaN|0ms/);
      }
    }
    assert.equal(logic.describeEvent(event({ type: 'session.settled', session_id: 's1', summary: null, completion: false })), null);
  });
});

describe('web channel scan setup', () => {
  function timers() {
    const pending = new Map<number, () => void>();
    let id = 0;
    return {
      pending,
      setTimeout(callback: () => void) { pending.set(++id, callback); return id; },
      clearTimeout(timer: number) { pending.delete(timer); },
    };
  }

  it('ignores a closed account or old channel response and clears polling on navigation', async () => {
    const answers: Array<(result: unknown) => void> = [];
    const clock = timers();
    const reader = logic.createChannelScanReader(() => new Promise((done) => answers.push(done)), () => {}, clock);
    const first = reader.open('one');
    const next = reader.open('two');
    answers[1]!({ status: 200, body: { scan: { status: 'waiting', verification_url: 'current' }, channel: {} } });
    await next;
    answers[0]!({ status: 200, body: { scan: { status: 'waiting', verification_url: 'stale' }, channel: {} } });
    await first;
    assert.equal(reader.state.scan.verification_url, 'current');
    assert.equal(clock.pending.size, 1);
    const refresh = reader.refresh();
    reader.close();
    assert.equal(clock.pending.size, 0);
    answers[2]!({ status: 200, body: { scan: { status: 'waiting', verification_url: 'signed-out' }, channel: {} } });
    await refresh;
    assert.equal(reader.state.scan, null);
    assert.equal(reader.state.kind, null);
    assert.equal(clock.pending.size, 0);
  });

  it('polls active attempts, stops on cancellation or completion, and can retry a network failure', async () => {
    const clock = timers();
    const methods: string[] = [];
    const answers: any[] = [
      { status: 200, body: { scan: null } },
      { status: 200, body: { scan: { status: 'starting' } } },
      { status: 200, body: { scan: { status: 'cancelled' } } },
      new Error('network'),
      { status: 200, body: { scan: { status: 'saved' }, channel: { configured: true } } },
    ];
    const reader = logic.createChannelScanReader(async (method: string) => {
      methods.push(method);
      const answer = answers.shift();
      if (answer instanceof Error) throw answer;
      return answer;
    }, () => {}, clock);
    await reader.open('one');
    await reader.start();
    assert.equal(clock.pending.size, 1);
    await reader.cancel();
    assert.equal(clock.pending.size, 0);
    assert.equal(reader.state.scan.status, 'cancelled');
    await reader.refresh();
    assert.equal(reader.state.error.status, 0);
    assert.equal(clock.pending.size, 0);
    await reader.refresh();
    assert.equal(reader.state.channel.configured, true);
    assert.equal(reader.state.scan.status, 'saved');
    assert.equal(clock.pending.size, 0);
    assert.deepEqual(methods, ['GET', 'POST', 'DELETE', 'GET', 'GET']);
  });
});

describe('web channel status and server details', () => {
  it('distinguishes a started receiver from an absent, disabled or failed one', () => {
    assert.equal(logic.channelState({ configured: false }).key, 'web.channels.notConfigured');
    assert.equal(logic.channelState({ configured: true, enabled: false }).key, 'web.channels.disabled');
    assert.equal(logic.channelState({ configured: true, enabled: true, starting: true }).key, 'web.channels.starting');
    assert.equal(logic.channelState({ configured: true, enabled: true, running: false }).key, 'web.channels.attention');
    assert.equal(logic.channelState({ configured: true, enabled: true, running: true }).key, 'web.channels.running');
    assert.equal(logic.channelState({ configured: true, enabled: true, running: true, error: 'failed' }).key, 'web.channels.attention');
  });

  it('ignores a prior server or refresh response and clears reports on lost access', async () => {
    const pending: Array<(value: any) => void> = [];
    const reader = logic.createServerReader(() => new Promise((done) => pending.push(done)));
    reader.open('alpha', { report: 'old' });
    const old = reader.refresh();
    reader.open('beta');
    const newer = reader.refresh();
    pending[1]!({ status: 200, body: { report: 'beta' } });
    await newer;
    pending[0]!({ status: 200, body: { report: 'alpha' } });
    await old;
    assert.equal(reader.state.info.report, 'beta');
    const removed = reader.refresh();
    pending[2]!({ status: 404, body: {} });
    await removed;
    assert.equal(reader.state.info, null);
    assert.equal(reader.state.loading, false);
  });
});

describe('web conversation configuration', () => {
  const options = {
    models: [
      { id: 'deep-model', label: 'Deep', reasoning_efforts: ['medium', 'ultra'], default_reasoning_effort: 'medium' },
      { id: 'small-model', label: 'Small', reasoning_efforts: ['low'], default_reasoning_effort: 'low' },
      { id: 'plain-model', label: 'Plain', reasoning_efforts: [], default_reasoning_effort: null },
    ],
    reasoning_efforts: ['low', 'medium', 'ultra'], work_modes: ['default', 'plan'],
    default_model: 'deep-model', default_reasoning_effort: 'medium',
  };

  it('uses the selected model’s efforts, preserves custom models and clears incompatible remembered choices', () => {
    assert.deepEqual(logic.reasoningEfforts(options, ''), ['medium', 'ultra']);
    assert.deepEqual(logic.reasoningEfforts(options, 'small-model'), ['low']);
    assert.deepEqual(logic.reasoningEfforts(options, 'plain-model'), []);
    assert.deepEqual(logic.reasoningEfforts(options, 'custom-provider/model'), ['low', 'medium', 'ultra']);
    assert.deepEqual(logic.normaliseSessionOptions(options, { model: 'small-model', reasoning_effort: 'ultra', work_mode: 'plan' }),
      { model: 'small-model', reasoning_effort: '', work_mode: 'plan' });
    assert.deepEqual(logic.normaliseSessionOptions(options, { model: 'custom-provider/model', reasoning_effort: 'ultra', work_mode: 'unknown' }),
      { model: 'custom-provider/model', reasoning_effort: 'ultra', work_mode: '' });
    assert.deepEqual(logic.normaliseSessionOptions(options, { model: '', reasoning_effort: '', work_mode: '' }),
      { model: '', reasoning_effort: '', work_mode: '' }, 'defaults are not converted to pinned choices');
  });

  it('uses Claude aliases and resolved IDs for effort support without borrowing another model’s capabilities', () => {
    const claude = {
      models: [
        { id: 'deep', label: 'Deep', resolved_model: 'native-deep', reasoning_efforts: ['low', 'high', 'max'], default_reasoning_effort: 'high', supports_auto_mode: true },
        { id: 'quick', label: 'Quick', resolved_model: 'native-quick', reasoning_efforts: [], default_reasoning_effort: null, supports_auto_mode: false },
      ],
      default_model: 'native-quick', default_reasoning_effort: null,
      reasoning_efforts: ['low', 'high', 'max'], work_modes: [],
      default_permission_mode: 'acceptEdits',
    };
    assert.deepEqual(logic.reasoningEfforts(claude, ''), []);
    assert.deepEqual(logic.reasoningEfforts(claude, 'native-quick'), []);
    assert.deepEqual(logic.reasoningEfforts(claude, 'deep'), ['low', 'high', 'max']);
    assert.deepEqual(logic.reasoningEfforts(claude, 'native-deep'), ['low', 'high', 'max']);
    assert.deepEqual(logic.reasoningEfforts(claude, 'gateway/custom'), ['low', 'high', 'max']);
    assert.equal(logic.reasoningDefault(claude, 'deep'), 'Agent default (High)');
    assert.equal(logic.reasoningDefault(claude, ''), 'Agent default');
    assert.equal(logic.modelHint(claude, 'deep'), '');
    assert.equal(logic.modelHint(claude, 'gateway/custom'), english.t('web.newTask.modelCustom'));
    assert.equal(logic.modelHint(null, 'deep'), '');
    assert.equal(logic.modeLabel('claude', null, claude.default_permission_mode), 'Agent default (Edit automatically)');
    assert.equal(logic.effectiveModeDefault('claude', { claude: 'auto' }, claude, 'native-quick'), 'acceptEdits');
    assert.equal(logic.effectiveModeDefault('claude', { claude: 'auto' }, claude, 'deep'), 'auto');
    assert.equal(logic.effectiveModeDefault('claude', { claude: 'auto' }, null, ''), 'auto');
    assert.equal(logic.effectiveModeDefault('codex', {}, claude, ''), null);
    assert.deepEqual(logic.normaliseSessionOptions(claude, { model: 'native-quick', reasoning_effort: 'max', work_mode: 'plan', mode: 'plan' }),
      { model: 'native-quick', reasoning_effort: '', work_mode: '', mode: 'plan' }, 'native plan is retained as a permission mode');
    assert.deepEqual(logic.normaliseSessionOptions(claude, { model: '', reasoning_effort: '', work_mode: '', mode: '' }),
      { model: '', reasoning_effort: '', work_mode: '', mode: '' }, 'showing effective defaults never pins them');
  });

  it('lists the agent default, every catalog model and a chosen unlisted ID before Other in the model menu', () => {
    const values = (choices: Array<{ value: string }>) => choices.map((choice) => choice.value);
    assert.deepEqual(logic.modelChoices(options, ''), [
      { value: '', label: 'Agent default (deep-model)' },
      { value: 'deep-model', label: 'Deep' },
      { value: 'small-model', label: 'Small' },
      { value: 'plain-model', label: 'Plain' },
      { value: logic.OTHER_MODEL, label: 'Other model ID…' },
    ]);
    assert.deepEqual(values(logic.modelChoices(options, 'small-model')), values(logic.modelChoices(options, '')), 'the chosen model hides none of the others');
    assert.deepEqual(values(logic.modelChoices(options, 'gateway/custom')), ['', 'deep-model', 'small-model', 'plain-model', 'gateway/custom', logic.OTHER_MODEL]);
    assert.deepEqual(logic.modelChoices(null, ''), [{ value: '', label: 'Agent default' }, { value: logic.OTHER_MODEL, label: 'Other model ID…' }]);
    assert.deepEqual(logic.modelChoices({ ...options, models: [] }, 'kept')[1], { value: 'kept', label: 'kept' }, 'a failed catalog keeps the remembered ID');
    const odd = { ...options, models: [{ id: 'a', label: 'A', resolved_model: 'native-a' }, { id: 'a', label: 'Again' }, { id: '', label: 'Blank' }, { id: logic.OTHER_MODEL, label: 'Clash' }] };
    assert.deepEqual(logic.modelChoices(odd, ''), [
      { value: '', label: 'Agent default (deep-model)' },
      { value: 'a', label: 'A · native-a' },
      { value: logic.OTHER_MODEL, label: 'Other model ID…' },
    ]);
  });

  it('preserves an explicit effort when an older Claude binary did not report that model’s capabilities', () => {
    const partial = {
      models: [{ id: 'old-model', label: 'Old', reasoning_efforts: [], default_reasoning_effort: null, reasoning_efforts_known: false }],
      default_model: 'old-model', default_reasoning_effort: null,
      reasoning_efforts: [], work_modes: [], incomplete: true,
    };
    const saved = { model: 'old-model', reasoning_effort: 'max', work_mode: '', mode: 'plan' };
    assert.equal(logic.reasoningEffortsKnown(partial, 'old-model'), false);
    assert.equal(logic.reasoningEffortsKnown(partial, 'custom-model'), false);
    assert.equal(logic.reasoningEffortsKnown(null, 'old-model'), false);
    assert.deepEqual(logic.normaliseSessionOptions(partial, saved), saved);
    const mixed = { ...partial, reasoning_efforts: ['low'] };
    const custom = { ...saved, model: 'custom-model' };
    assert.equal(logic.reasoningEffortsKnown(mixed, custom.model), false);
    assert.deepEqual(logic.normaliseSessionOptions(mixed, custom), custom, 'a partial catalog cannot disprove a custom model’s saved effort');
    const reported = { ...partial, models: [{ ...partial.models[0], reasoning_efforts_known: true }], incomplete: false };
    assert.equal(logic.reasoningEffortsKnown(reported, 'old-model'), true);
    assert.equal(logic.normaliseSessionOptions(reported, saved).reasoning_effort, '', 'an explicit native lack of support clears an incompatible choice');
  });

  it('ignores discovery replies for an old Node, folder or agent, including after A → B → A', async () => {
    const answers: Array<(result: unknown) => void> = [];
    const reader = logic.createAgentOptionsReader(() => new Promise((done) => answers.push(done)));
    const old = reader.open('a', 'codex', '/old');
    const other = reader.open('b', 'claude', '/work');
    const current = reader.open('a', 'codex', '/new');
    answers[2]!({ status: 200, body: { options, error: false } });
    await current;
    answers[0]!({ status: 200, body: { options: { default_model: 'stale' }, error: false } });
    answers[1]!({ status: 200, body: { options: { default_model: 'wrong-agent' }, error: false } });
    await Promise.all([old, other]);
    assert.equal(reader.state.options.default_model, 'deep-model');
    assert.deepEqual(reader.state.context, { node: 'a', agent: 'codex', cwd: '/new' });
    assert.equal(reader.state.loading, false);
    const late = reader.refresh();
    reader.close();
    answers[3]!({ status: 200, body: { options, error: false } });
    await late;
    assert.equal(reader.state.options, null);
    assert.equal(reader.state.context, null);
  });

  it('keeps an explicit Default choice available when a Codex Node reports only Plan', async () => {
    const reported = { ...options, work_modes: ['plan'] };
    const reader = logic.createAgentOptionsReader(async () => ({ status: 200, body: { options: reported, error: false } }));
    await reader.open('a', 'codex', '/work');
    assert.deepEqual(reader.state.options.work_modes, ['default', 'plan']);
    assert.equal(logic.normaliseSessionOptions(reader.state.options, { work_mode: 'default' }).work_mode, 'default');
    assert.equal(logic.normaliseSessionOptions(reader.state.options, { work_mode: '' }).work_mode, '');
    assert.deepEqual(reported.work_modes, ['plan'], 'the Node response is not mutated');
    await reader.refresh();
    assert.deepEqual(reader.state.options.work_modes, ['default', 'plan']);

    for (const [agent, work_modes] of [['codex', []], ['codex', ['default', 'plan']], ['claude', []], ['claude', ['plan']]] as const) {
      const native = { ...options, work_modes };
      const unchanged = logic.createAgentOptionsReader(async () => ({ status: 200, body: { options: native, error: false } }));
      await unchanged.open('a', agent, '/work');
      assert.equal(unchanged.state.options, native, 'complete metadata and other agents keep their own modes');
    }
  });

  it('allows retry after failed discovery and keeps a partial native response visibly incomplete', async () => {
    let fail = true;
    const reader = logic.createAgentOptionsReader(async () => {
      if (fail) throw new Error('network');
      return { status: 200, body: { options, error: true } };
    });
    await reader.open('a', 'codex', '/work');
    assert.equal(reader.state.loading, false);
    assert.equal(reader.state.error.status, 0);
    fail = false;
    await reader.refresh();
    assert.equal(reader.state.options, options);
    assert.ok(reader.state.error);
  });
});

describe('web folder selection', () => {
  const listing = (node: string, path: string) => ({ node, path, parent: '/', directories: [], agent: 'claude', agents: ['claude', 'codex'], modes: {} });

  it('requires an explicit folder choice, and clears it when switching Nodes', async () => {
    const browser = logic.createDirectoryBrowser(async (node: string, path: string | null) => ({
      status: 200, body: listing(node, path ?? `/${node}/home`),
    }));
    assert.equal(browser.choose(), false);
    browser.reset('a');
    await browser.browse();
    assert.equal(browser.state.selected, null);
    assert.equal(browser.choose(), true);
    assert.equal(browser.state.selected.path, '/a/home');
    browser.reset('b');
    assert.equal(browser.state.selected, null);
    assert.equal(browser.state.listing, null);
    assert.equal(browser.choose(), false);
    await browser.browse('/b/work');
    browser.choose();
    assert.equal(browser.state.selected.path, '/b/work');
    assert.equal(browser.state.selected.node, 'b');
  });

  it('ignores old answers even after switching A to B and back to A', async () => {
    const answers: Array<(result: unknown) => void> = [];
    const browser = logic.createDirectoryBrowser(() => new Promise((done) => answers.push(done)));
    browser.reset('a');
    const oldA = browser.browse('/old-a');
    browser.reset('b');
    const oldB = browser.browse('/b');
    browser.reset('a');
    const current = browser.browse('/current-a');
    assert.equal(browser.choose(), false, 'a loading folder cannot be selected');
    answers[2]!({ status: 200, body: listing('a', '/current-a') });
    await current;
    browser.choose();
    answers[0]!({ status: 200, body: listing('a', '/old-a') });
    answers[1]!({ status: 200, body: listing('b', '/b') });
    await Promise.all([oldA, oldB]);
    assert.equal(browser.state.listing.path, '/current-a');
    assert.equal(browser.state.selected.path, '/current-a');
  });

  it('keeps the newest browse on the same Node and allows a failed query to be retried', async () => {
    const answers: Array<(result: unknown) => void> = [];
    const browser = logic.createDirectoryBrowser(() => new Promise((done) => answers.push(done)));
    browser.reset('a');
    const old = browser.browse('/old');
    const failed = browser.browse('/missing');
    answers[1]!({ status: 422, body: { error: { code: 'directory_unavailable' } } });
    await failed;
    answers[0]!({ status: 200, body: listing('a', '/old') });
    await old;
    assert.equal(browser.state.listing, null);
    assert.equal(browser.state.error.status, 422);
    assert.equal(browser.choose(), false);
    const retry = browser.browse('/fixed');
    answers[2]!({ status: 200, body: listing('a', '/fixed') });
    await retry;
    assert.equal(browser.state.error, null);
    assert.equal(browser.choose(), true);
    assert.equal(browser.state.selected.path, '/fixed');
  });
});

const question = (overrides: Record<string, unknown> = {}) => ({
  question: 'Which one?',
  header: 'Pick',
  options: [
    { label: 'Red', description: null },
    { label: 'Blue', description: 'the calm one' },
  ],
  multiSelect: false,
  ...overrides,
});

describe('web logic: tool summaries', () => {
  it('shows a Bash command as code, after its description', () => {
    const card = logic.summariseTool('Bash', { command: 'rm -rf build', description: 'Clean the build' });
    assert.equal(card.headline, 'Bash');
    assert.deepEqual(card.blocks[0], { kind: 'markdown', text: 'Clean the build' });
    assert.deepEqual(card.blocks[1], { kind: 'code', text: 'rm -rf build' });
  });

  it('heads an Edit with its path and line delta, and previews the diff', () => {
    const card = logic.summariseTool('Edit', { file_path: '/a/b.ts', old_string: 'x', new_string: 'x\ny\nz' });
    assert.equal(card.blocks[0].text, '/a/b.ts\n+2 lines');
    assert.equal(card.blocks[1].kind, 'code');
    assert.match(card.blocks[1].text, /^- x\n\+ x\n\+ y\n\+ z$/);
  });

  it('names an MCP tool by server and tool', () => {
    assert.equal(logic.summariseTool('mcp__github__create_issue', { title: 't' }).headline, 'github::create_issue');
  });

  it('lists the arguments of a tool it has no summary for, and keeps the full input', () => {
    const input = { alpha: 1, beta: 'two', gamma: { nested: true } };
    const card = logic.summariseTool('Mystery', input);
    assert.equal(card.headline, 'Mystery');
    assert.equal(card.blocks[0].text, 'alpha: 1\nbeta: two\ngamma: {"nested":true}');
    assert.deepEqual(JSON.parse(card.full), input);
  });

  it('clamps a long command and says where the rest is', () => {
    const command = Array.from({ length: 30 }, (_, i) => `echo ${i}`).join('\n');
    const text = logic.summariseTool('Bash', { command }).blocks[0].text;
    assert.equal(text.split('\n').length, 15);
    assert.match(text, /16 more line/);
  });
});

describe('web logic: answering questions', () => {
  it('keeps one label for a single-select question', () => {
    const built = logic.buildAnswers([question()], [{ labels: ['Red', 'Blue'], text: '' }]);
    assert.deepEqual(built.answers, [['Red']]);
    assert.equal(built.complete, true);
  });

  it('keeps several labels and the typed text for a multi-select question', () => {
    const built = logic.buildAnswers([question({ multiSelect: true })], [{ labels: ['Red', 'Blue'], text: ' Green ' }]);
    assert.deepEqual(built.answers, [['Red', 'Blue', 'Green']]);
  });

  it('lets typed words replace a single pick', () => {
    assert.deepEqual(logic.buildAnswers([question()], [{ labels: ['Red'], text: 'neither' }]).answers, [['neither']]);
  });

  it('answers a free-text question with the typed text only', () => {
    const built = logic.buildAnswers([question({ options: [], freeText: 'a number' })], [{ labels: ['Red'], text: '42' }], { form: true });
    assert.deepEqual(built.answers, [['42']]);
  });

  it('drops labels the question never offered', () => {
    assert.deepEqual(logic.buildAnswers([question({ multiSelect: true })], [{ labels: ['Red', 'Forged'], text: '' }]).answers, [['Red']]);
  });

  it('refuses to send while a required question is unanswered, naming it', () => {
    const built = logic.buildAnswers([question(), question({ header: 'Size' })], [{ labels: ['Red'], text: '' }, { labels: [], text: '' }]);
    assert.equal(built.complete, false);
    assert.deepEqual(built.missing, ['Size']);
  });

  it('lets a form leave an optional field blank', () => {
    const built = logic.buildAnswers([question({ required: false })], [{ labels: [], text: '' }], { form: true });
    assert.equal(built.complete, true);
    assert.deepEqual(built.answers, [[]]);
  });

  it('does not let the agent’s own question be left blank, even one marked optional', () => {
    const built = logic.buildAnswers([question({ required: false })], [{ labels: [], text: '' }]);
    assert.equal(built.complete, false);
  });
});

describe('web logic: outcomes', () => {
  it('describes who decided', () => {
    assert.equal(logic.describeOutcome({ outcome: 'allow_once', decided_by: 'hub:operator' }, 'hub:operator'), 'Approved once, from this page');
    assert.equal(logic.describeOutcome({ outcome: 'deny', decided_by: 'hub:ann@d_1' }, 'hub:ann'), 'Rejected, from your app');
    assert.equal(logic.describeOutcome({ outcome: 'deny', decided_by: 'hub:bob' }, 'hub:ann'), 'Rejected, from HQ (bob)');
    assert.equal(logic.describeOutcome({ outcome: 'deny', decided_by: 'hub:annie' }, 'hub:ann'), 'Rejected, from HQ (annie)');
    assert.equal(logic.describeOutcome({ outcome: 'deny', decided_by: 'im:42' }), 'Rejected, on another surface (im:42)');
    assert.equal(logic.describeOutcome({ outcome: 'cancelled', decided_by: null }), 'Cancelled by the Leader');
    assert.match(logic.describeOutcome({ outcome: 'abandoned', decided_by: null, reason: 'session_killed' }), /let go/);
  });

  it('turns each decide status into what the card should say', () => {
    const ok = logic.decideResult(200, { outcome: 'allow_session', decided_by: 'hub:operator' });
    assert.deepEqual([ok.done, ok.tone], [true, 'ok']);
    assert.match(ok.text, /Approved for this intern/);

    const lost = logic.decideResult(409, { error: { code: 'already_resolved' }, outcome: 'deny', decided_by: 'im:1' });
    assert.deepEqual([lost.done, lost.tone], [true, 'warn']);
    assert.match(lost.text, /Already resolved: Rejected, on another surface/);
    assert.match(logic.decideResult(409, { error: { code: 'already_resolved' } }).text, /elsewhere/);
    const conflict = logic.decideResult(409, { error: { message: 'request still pending' } });
    assert.deepEqual([conflict.done, conflict.tone, conflict.text], [false, 'error', 'request still pending']);

    assert.deepEqual([logic.decideResult(202, { status: 'sent' }).done, logic.decideResult(202, {}).tone], [false, 'info']);
    assert.match(logic.decideResult(503, {}).text, /offline/);
    const other = logic.decideResult(422, { error: { message: 'wrong decision' } });
    assert.deepEqual([other.done, other.tone, other.text], [false, 'error', 'wrong decision']);
    assert.equal(logic.decideResult(500, null).text, 'Failed (500)');
  });
});

describe('web logic: Sessions', () => {
  const session = (overrides: Record<string, unknown> = {}) => ({ origin: 'daemon', state: 'working', residency: 'warm', ...overrides });

  it('uses the same folder name for terminal, managed and historical Sessions', () => {
    for (const project of ['home-codex', '/home/op/boss-agent', 'old-project-id']) {
      const item = { project, cwd: '/home/op/boss-agent', session_id: 's_abc123xyz', title: 'Native title' };
      assert.equal(logic.sessionLabel(item), 'boss-agent · Native title');
      assert.equal(logic.projectRow({ name: project, cwd: item.cwd }, 0).name, 'boss-agent');
      assert.equal(item.project, project, 'displaying a folder never rewrites its routing id');
    }
    for (const cwd of ['/srv/项目 with spaces/', '/deleted/folder', '/', 'C:\\work\\boss-agent\\', 'C:\\', null, '']) {
      assert.equal(logic.projectDisplayName('legacy-id', cwd), projectDisplayName('legacy-id', cwd));
    }
  });

  it('offers Stop and Kill on a working Session Boss Agent started', () => {
    assert.deepEqual(logic.sessionActions(session()), { stop: true, kill: true });
    assert.deepEqual(logic.sessionActions(session({ state: 'settled' })), { stop: false, kill: true });
  });

  it('requires advertised terminal controls and refuses offline or exited controls', () => {
    assert.deepEqual(logic.sessionActions(session({ origin: 'terminal' })), { stop: false, kill: false });
    const native = session({ origin: 'terminal', controls: { interrupt: true, kill: true } });
    assert.deepEqual(logic.sessionActions(native), { stop: true, kill: true });
    assert.deepEqual(logic.sessionActions({ ...native, state: 'parked' }), { stop: true, kill: true });
    assert.deepEqual(logic.sessionActions({ ...native, state: 'settled' }), { stop: false, kill: true });
    assert.deepEqual(logic.sessionActions({ ...native, state: 'exited' }), { stop: false, kill: false });
    assert.deepEqual(logic.sessionActions(native, false), { stop: false, kill: false });
    assert.deepEqual(logic.sessionActions(session({ origin: 'terminal', controls: { interrupt: false, kill: true } })), { stop: false, kill: true });
    assert.deepEqual(logic.sessionActions(session(), false), { stop: false, kill: false });
    assert.deepEqual(logic.sessionActions(session({ state: 'exited' })), { stop: false, kill: false });
  });

  it('uses the same advertised action rules on the page and messaging surfaces for either origin', () => {
    for (const origin of ['terminal', 'daemon'] as const) {
      for (const state of ['working', 'parked', 'settled', 'exited'] as const) {
        for (const controls of [
          { interrupt: false, kill: false }, { interrupt: true, kill: false },
          { interrupt: false, kill: true }, { interrupt: true, kill: true },
        ]) {
          const current = { origin, state, controls };
          const available = sessionActions(current);
          assert.deepEqual(available, sessionActions({ ...current, origin: origin === 'terminal' ? 'daemon' : 'terminal' }));
          assert.deepEqual(logic.sessionActions(current), available);
          assert.deepEqual(logic.sessionActions(current, false), { stop: false, kill: false });
          assert.deepEqual(sessionActions(current, false), { stop: false, kill: false });
        }
      }
    }
  });

  it('shows every unarchived task by default, and narrows it by state or by residency', () => {
    assert.equal(logic.showsSession(session(), 'unarchived'), true);
    assert.equal(logic.showsSession(session(), 'settled'), false);
    assert.equal(logic.showsSession(session({ state: 'settled', residency: 'cold' }), 'cold'), true);
    assert.equal(logic.showsSession(session({ state: 'settled', residency: 'cold' }), 'warm'), false);
    assert.equal(logic.showsSession(session({ state: 'exited' }), 'unarchived'), true, 'an ended task stays until it is archived');
    assert.equal(logic.showsSession(session({ state: 'exited' }), 'exited'), true);
    assert.equal(logic.showsSession(session({ state: 'exited', residency: 'cold' }), 'cold'), false);
    assert.equal(logic.showsSession(session(), 'exited'), false);
    assert.equal(logic.showsSession(session({ repository: 'github.com/acme/boss-agent' }), 'unarchived', 'github.com/acme/boss-agent'), true);
    assert.equal(logic.showsSession(session({ repository: null }), 'all', 'github.com/acme/boss-agent'), false);
    assert.equal(logic.isCold(session({ state: 'settled', residency: 'cold' })), true);
    assert.equal(logic.isCold(session({ residency: 'cold' })), false);
    // A native terminal reachable for messages is not a finished task waiting cold (ADR-0025).
    const terminal = (execution: string | undefined) => session({ state: 'settled', residency: 'cold', origin: 'terminal', execution,
      controls: { interrupt: false, kill: false, prompt: true } });
    assert.equal(logic.isCold(terminal('observed')), false);
    assert.equal(logic.isCold(terminal('persistent')), false);
    assert.equal(logic.isCold(terminal('runtime')), true, 'an ended conversation the Runtime would resume rests cold');
  });

  it('names a Node\'s lasting reason a message cannot reach a Session, and nothing else', () => {
    const terminal = (controls: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
      session({ state: 'settled', origin: 'terminal', controls: { interrupt: false, kill: false, ...controls }, ...extra });
    assert.deepEqual(logic.originParts(terminal({ prompt: false, prompt_reason: 'terminal_live' })),
      { text: 'terminal', note: "can't continue here", title: logic.t('web.task.terminalLive') });
    assert.equal(logic.originParts(terminal({ prompt: false, prompt_reason: 'native_server' })).note, 'Codex server not running');
    assert.equal(logic.originParts(terminal({ prompt: false })).note, null, 'a passing outage or a hosted terminal holding input');
    assert.equal(logic.originParts(terminal({ prompt: false, prompt_reason: 'from-a-newer-node' })).note, null);
    assert.equal(logic.originParts(terminal({ prompt: true, prompt_reason: 'terminal_live' })).note, null);
    assert.equal(logic.originParts(terminal({ prompt: false, prompt_reason: 'terminal_live' }, { archived_at: 1 })).note, null);
    assert.equal(logic.originParts(session()).text, 'Boss Agent');
    assert.equal(logic.promptUnavailableKey(terminal({ prompt: false, prompt_reason: 'terminal_live' })), 'web.task.terminalLive');
    assert.equal(logic.promptUnavailableKey(terminal({ prompt: false, prompt_reason: 'native_server' })), 'web.task.codexServer');
    assert.equal(logic.promptUnavailableKey(terminal({ prompt: false })), 'web.task.promptUnavailable');
  });

  it('says what a Settled Session last did, and nothing while a Turn is in flight', () => {
    const turn = (extra: Record<string, unknown>) => ({ at: 0, outcome: 'completed', text: null, duration_ms: null, cost_usd: null, ...extra });
    const settled = (lastTurn: unknown) => session({ state: 'settled', last_turn: lastTurn });
    assert.equal(logic.lastTurnLine(settled(turn({ text: 'Fixed the flaky test.' })), 60_000).text, 'Fixed the flaky test.');
    assert.equal(logic.lastTurnLine(settled(turn({ text: 'x' })), 60_000).title, 'x\n\nLast instruction ended 1m ago');
    const failed = logic.lastTurnLine(settled(turn({ outcome: 'failed', text: 'No such file' })), 0);
    assert.deepEqual([failed.text, failed.tone], ['Instruction failed · No such file', 'error']);
    assert.equal(logic.lastTurnLine(settled(turn({ outcome: 'interrupted', duration_ms: 3_200 })), 0).text, 'Halted · 3.2s');
    assert.equal(logic.lastTurnLine(settled(turn({ duration_ms: 500 })), 0).text, 'Instruction done · 500ms');
    assert.equal(logic.lastTurnLine(settled(turn({})), 0), null, 'nothing worth a line');
    assert.equal(logic.lastTurnLine(settled(null), 0), null);
    assert.equal(logic.lastTurnLine(session({ last_turn: turn({ text: 'old' }) }), 0), null, 'working: the last Turn is not what it is doing');
  });

  it('labels parked and cold Sessions', () => {
    assert.match(logic.stateLabel(session({ state: 'parked' })), /awaiting your call/);
    assert.equal(logic.stateLabel(session({ state: 'settled', residency: 'cold' })), 'standing by');
  });

  it('puts completed work in the archive while keeping its history openable and requiring restoration to continue', () => {
    for (const origin of ['daemon', 'terminal']) {
      const done = session({ origin, state: 'settled', archived_at: 123 });
      assert.equal(logic.stateLabel(done), 'archived');
      assert.equal(logic.statusLabel({ ...done, detail: 'failed' }).text, 'archived');
      assert.equal(logic.showsSession(done, 'unarchived'), false);
      assert.equal(logic.showsSession(done, 'cold'), false);
      assert.equal(logic.showsSession(done, 'archived'), true);
      assert.equal(logic.showsSession(done, 'all'), true);
      assert.equal(logic.canContinue(done), false);
      assert.deepEqual(logic.sessionActions(done), { stop: false, kill: false });
      assert.equal(logic.canArchive({ ...done, archived_at: null }), true);
      assert.equal(logic.canArchive({ ...done, archived_at: null }, false), false);
    }
    assert.equal(logic.showsSession(session(), 'archived'), false);
    assert.equal(logic.canArchive(session({ state: 'exited' })), true);
    assert.equal(logic.showsSession(session({ state: 'exited', archived_at: 123 }), 'exited'), false);
  });

  it('does not archive or hide a running Turn or unanswered request', () => {
    for (const current of [
      session({ state: 'working' }), session({ state: 'parked' }),
      session({ state: 'settled', parked_on: ['a1'] }),
      session({ state: 'settled', waiting_on: ['clarification'] }),
    ]) {
      assert.equal(logic.canArchive(current), false);
      assert.equal(logic.isArchived({ ...current, archived_at: 123 }), false);
      assert.equal(logic.showsSession({ ...current, archived_at: 123 }, 'unarchived'), true);
      assert.equal(logic.showsSession({ ...current, archived_at: 123 }, 'archived'), false);
    }
  });
});

describe('web logic: countdown', () => {
  it('counts by the Hub’s clock', () => {
    const now = 1_000_000;
    // Our clock is five minutes behind the Hub's, so only five of the ten are left.
    const left = logic.countdown(now + 600_000, now, 300_000);
    assert.equal(left.text, 'about 5 min left');
    assert.equal(left.urgent, false);
  });

  it('is urgent in the last two minutes, and says so once it has passed', () => {
    assert.equal(logic.countdown(1_090_000, 1_000_000).urgent, true);
    assert.equal(logic.countdown(1_060_000, 1_000_000).urgent, true);
    assert.equal(logic.countdown(900_000, 1_000_000).expired, true);
    assert.equal(logic.countdown(null, 1_000_000), null);
  });
});

describe('web logic: the order of Waiting on you', () => {
  const now = 1_000_000;
  const approval = (id: string, extra: Record<string, unknown>) => ({ approval_id: id, stale: false, expires_at: null, requested_at: 0, ...extra });

  it('puts what can be answered first, soonest to expire on top, then expired, then stale', () => {
    const ordered = logic.orderApprovals(
      [
        approval('stale', { stale: true, expires_at: now + 60_000 }),
        approval('expired', { expires_at: now - 1 }),
        approval('later', { expires_at: now + 500_000 }),
        approval('open-ended', { expires_at: null }),
        approval('soon', { expires_at: now + 90_000 }),
      ],
      now,
    );
    assert.deepEqual(ordered.map((item: { approval_id: string }) => item.approval_id), ['soon', 'later', 'open-ended', 'expired', 'stale']);
  });

  it('counts only what can be answered as waiting; the rest is held', () => {
    const approvals = [
      approval('open', { expires_at: now + 60_000 }),
      approval('open-ended', { expires_at: null }),
      approval('expired', { expires_at: now - 1 }),
      approval('stale', { stale: true }),
    ];
    assert.deepEqual(logic.waitingCounts(approvals, now), { open: 2, held: 2 });
    assert.deepEqual(logic.waitingCounts([], now), { open: 0, held: 0 });
  });
});

describe('web logic: what Allow for this Session grants', () => {
  it('shows the Session-scoped rules the hook would add', () => {
    const scope = logic.sessionScope([
      { type: 'addRules', destination: 'localSettings', rules: [{ toolName: 'Bash', ruleContent: 'rm:*' }] },
      { type: 'addRules', destination: 'session', rules: [{ toolName: 'Bash', ruleContent: 'npm test:*' }, { toolName: 'Read' }] },
    ]);
    assert.deepEqual(scope, { kind: 'rules', text: 'Bash(npm test:*), Read' });
  });

  it('falls back to a Session-scoped mode, and to nothing', () => {
    assert.deepEqual(logic.sessionScope([{ type: 'setMode', destination: 'session', mode: 'acceptEdits' }]), { kind: 'mode', text: 'acceptEdits' });
    assert.equal(logic.sessionScope([{ type: 'setMode', destination: 'projectSettings', mode: 'acceptEdits' }]), null);
    assert.equal(logic.sessionScope(undefined), null);
    assert.equal(logic.sessionScope([{ type: 'addRules', destination: 'session', rules: [] }]), null);
  });
});

describe('web logic: the feed', () => {
  const frame = (event: Record<string, unknown>, node = 'alpha', category?: string) => ({ t: 'event', seq: 1, hub_epoch: 'e', node, received_at: 5, event, category });
  const turn = { session_id: 's_1', turn_id: 't1' };
  const delta = (text: string, node?: string) => frame({ type: 'turn.delta', ...turn, text }, node, 'progress');
  const output = (text: string, category: string) => frame({ type: 'turn.output', ...turn, text }, 'alpha', category);
  const completed = (result: string | null, category: string, more = {}) => frame({ type: 'turn.completed', ...turn, result, is_error: false, interrupted: false, duration_ms: 1_000, cost_usd: null, ...more }, 'alpha', category);
  const fold = (...frames: unknown[]): any => frames.reduce((feed, next) => logic.reduceFeed(feed, next), logic.emptyFeed());
  const live = (feed: any) => [...feed.live.values()].map(({ body, writing }) => ({ body, writing }));
  const kept = (feed: any) => feed.items.map((item: any) => `${item.category}: ${item.body}`);

  it('gives a task one line for what it says on its way, which its next words take over and the end of its Turn removes', () => {
    const feed = fold(delta('Hel'), delta('lo'));
    assert.deepEqual(live(feed), [{ body: 'Hello', writing: true }]);
    const first = [...feed.live.values()][0].line;
    logic.reduceFeed(feed, output('Hello.', 'progress'));
    assert.deepEqual(live(feed), [{ body: 'Hello.', writing: false }]);
    assert.equal([...feed.live.values()][0].line, first, 'whole, the words stay where they were written');
    logic.reduceFeed(feed, delta('Next'));
    assert.deepEqual(live(feed), [{ body: 'Next', writing: true }]);
    assert.ok([...feed.live.values()][0].line > first, 'new words are the newest line');
    assert.deepEqual(kept(feed), []);
    logic.reduceFeed(feed, completed('All green.', 'done'));
    assert.deepEqual([live(feed), kept(feed)], [[], ['done: All green.']]);
  });

  it('tells a result once, and loses no words that differ from it', () => {
    assert.deepEqual(kept(fold(output('- a report', 'output'), completed('- a report', 'done'))), ['done: - a report']);
    assert.deepEqual(kept(fold(output('- a report', 'output'), completed('API error', 'failed', { is_error: true }))), ['output: - a report', 'failed: API error']);
    // Codex gives no result for a Turn that was stopped.
    assert.deepEqual(kept(fold(output('Reading on.', 'progress'), completed(null, 'failed', { interrupted: true }))), ['failed: Reading on.']);
    // The plan follows, whole, on a line of its own.
    const plan = { plan_id: 'plan-1', preview: '- a', state: 'pending' };
    assert.deepEqual(kept(fold(output('- a plan', 'output'), completed('- a plan', 'plan', { plan_ready: true }), frame({ type: 'plan.ready', session_id: 's_1', plan, plan_text: '- a plan' }, 'alpha', 'plan'))), ['plan: - a plan']);
  });

  it('leaves a report from work that goes on as the task\'s one line, and says what goes on after a result', () => {
    const feed = fold(output('3 of 5 done.', 'progress'), completed('3 of 5 done.', 'progress'));
    assert.deepEqual([live(feed), kept(feed)], [[{ body: '3 of 5 done.', writing: false }], []]);
    assert.match(fold({ ...completed('Started.', 'done'), running: 2 }).items[0].title, /2 background tasks/);
  });

  it('keeps the same task id on two Nodes apart, and drops the line of an agent that is gone', () => {
    const feed = fold(delta('a', 'alpha'), delta('b', 'beta'));
    assert.equal(feed.live.size, 2);
    logic.reduceFeed(feed, frame({ type: 'session.exited', session_id: 's_1', reason: 'crashed', detail: null }, 'beta', 'exit'));
    assert.deepEqual(live(feed), [{ body: 'a', writing: true }]);
  });

  it('clears old activity and unfinished words before replaying saved activity on resync', () => {
    const feed = fold(frame({ type: 'notice', level: 'info', text: 'old' }), delta('unfinished'));
    logic.reduceFeed(feed, { t: 'resync', hub_epoch: 'new', seq: 10 });
    assert.equal(feed.items.length, 0);
    assert.equal(feed.live.size, 0);
    logic.reduceFeed(feed, frame({ type: 'notice', level: 'info', text: 'saved' }));
    assert.deepEqual(feed.items.map((item: { title: string }) => item.title), ['saved']);
  });

  it('keeps no more than FEED_LIMIT items', () => {
    const feed = logic.emptyFeed();
    for (let i = 0; i < logic.FEED_LIMIT + 20; i++) {
      logic.reduceFeed(feed, frame({ type: 'notice', session_id: null, level: 'info', text: `n${i}`, request_id: null }));
    }
    assert.equal(feed.items.length, logic.FEED_LIMIT);
    assert.equal(feed.items.at(-1).title, `n${logic.FEED_LIMIT + 19}`);
  });
});

describe('web logic: agent, mode, and a task\'s history', () => {
  it('names what a task runs on, and nothing for a terminal\'s', () => {
    assert.equal(logic.runsOn({ agent: 'codex', mode: 'read-only' }), 'Codex · Read Only');
    assert.equal(logic.runsOn({ agent: 'claude', mode: 'acceptEdits' }), 'Claude · Edit automatically');
    assert.equal(logic.runsOn({ agent: 'claude', mode: null }), 'Claude · Agent default', 'no Mode is said, not left out');
    assert.equal(logic.runsOn({ agent: 'gemini', mode: 'yolo' }), 'gemini · yolo', 'what the page has no word for, as sent');
    assert.equal(logic.runsOn({ agent: null, mode: null }), null);
  });

  it('lets a finished Boss Agent task be continued, but not a terminal\'s or an offline Node\'s', () => {
    assert.equal(logic.canContinue({ origin: 'daemon', state: 'exited' }), true);
    assert.equal(logic.canContinue({ origin: 'daemon', state: 'settled' }, false), false);
    assert.equal(logic.canContinue({ origin: 'terminal', state: 'working' }), false);
  });

  it('tells a history as the Operator\'s words, the agent\'s, and quiet lines between', () => {
    const lines = logic.historyLines(
      [
        { kind: 'prompt', at: 1, turn_id: 't1', text: 'fix the build' },
        { kind: 'approval', at: 2, approval_id: 'a1', park_kind: 'approval', tool_name: 'Bash', tool_input: { command: 'pnpm test' }, outcome: 'allowed', decided_by: 'hub:operator' },
        { kind: 'approval', at: 3, approval_id: 'a2', park_kind: 'question', tool_name: 'ask', tool_input: {}, outcome: null, decided_by: null },
        { kind: 'output', at: 4, turn_id: 't1', text: 'Fixed.' },
        { kind: 'turn_end', at: 5, turn_id: 't1', outcome: 'failed', duration_ms: 1_500, cost_usd: null },
        { kind: 'exited', at: 6, reason: 'killed' },
      ],
      'hub:operator',
    );
    assert.deepEqual(
      lines.map((line: any) => [line.role, line.tone ?? null]),
      [
        ['you', null],
        ['event', 'quiet'],
        ['event', 'attention'],
        ['agent', null],
        ['event', 'error'],
        ['event', 'quiet'],
      ],
    );
    assert.equal(lines[0].text, 'fix the build');
    assert.equal(lines[3].text, 'Fixed.');
    assert.match(lines[2].text, /question/i);
    assert.match(lines[4].text, /1\.5s/);
    assert.match(lines[5].text, /let go/);
  });

  it('keeps what each Turn in progress has done, and forgets it when the Turn ends', () => {
    const activity = new Map();
    const call = (turn: string, tool: string, input?: Record<string, unknown>) =>
      ({ type: 'turn.activity', session_id: 's_1', turn_id: turn, tool_name: tool, ...(input ? { tool_input: input } : {}) });
    assert.equal(logic.reduceActivity(activity, 'box', call('t1', 'Read', { file_path: 'a' }), 1), true);
    logic.reduceActivity(activity, 'box', call('t1', 'Bash', { command: 'ls' }), 2);
    logic.reduceActivity(activity, 'other', call('t9', 'Grep'), 3);
    const { updated, ...turn } = logic.activityOf(activity, 'box', 's_1');
    assert.equal(typeof updated, 'number');
    assert.deepEqual(turn, {
      turn_id: 't1', count: 2,
      steps: [{ at: 1, tool_name: 'Read', tool_input: { file_path: 'a' } }, { at: 2, tool_name: 'Bash', tool_input: { command: 'ls' } }],
    });
    // Another Session's Turn, or another Node's, is its own.
    assert.equal(logic.activityOf(activity, 'other', 's_1').count, 1);
    // A newer Turn starts afresh; the end of an older one does not touch it.
    logic.reduceActivity(activity, 'box', call('t2', 'Edit', { file_path: 'b' }), 4);
    assert.equal(logic.reduceActivity(activity, 'box', { type: 'turn.completed', session_id: 's_1', turn_id: 't1' }), false);
    assert.equal(logic.activityOf(activity, 'box', 's_1').turn_id, 't2');
    assert.equal(logic.reduceActivity(activity, 'box', { type: 'turn.completed', session_id: 's_1', turn_id: 't2' }), true);
    assert.equal(logic.activityOf(activity, 'box', 's_1'), null);
    assert.equal(logic.reduceActivity(activity, 'other', { type: 'session.exited', session_id: 's_1', reason: 'crashed' }), true);
    assert.equal(activity.size, 0);
    // Only the newest calls are kept, while the count says how many there were.
    for (let i = 0; i < logic.ACTIVITY_KEEP + 10; i++) logic.reduceActivity(activity, 'box', call('t3', 'Bash', { command: `step ${i}` }), i);
    const kept = logic.activityOf(activity, 'box', 's_1');
    assert.equal(kept.steps.length, logic.ACTIVITY_KEEP);
    assert.equal(kept.count, logic.ACTIVITY_KEEP + 10);
    assert.equal(kept.steps.at(-1).tool_input.command, `step ${logic.ACTIVITY_KEEP + 9}`);
  });

  it('takes a history answer\'s activity unless the stream has shown more, or anything since it was asked', () => {
    const activity = new Map();
    const recorded = { turn_id: 't1', count: 3, steps: [{ at: 1, tool_name: 'Read' }] };
    assert.equal(logic.seedActivity(activity, 'box', 's_1', recorded), true);
    const asked = Date.now();
    logic.reduceActivity(activity, 'box', { type: 'turn.activity', session_id: 's_1', turn_id: 't2', tool_name: 'Bash' }, 2);
    // An answer asked for before that call knows nothing of it, and must not undo it.
    assert.equal(logic.seedActivity(activity, 'box', 's_1', null, asked - 1), false);
    assert.equal(logic.seedActivity(activity, 'box', 's_1', recorded, asked - 1), false);
    assert.equal(logic.activityOf(activity, 'box', 's_1').turn_id, 't2');
    // A later answer about the same Turn that has seen less leaves the stream's count.
    const later = Date.now() + 1_000;
    assert.equal(logic.seedActivity(activity, 'box', 's_1', { turn_id: 't2', count: 1, steps: [] }, later), false);
    assert.equal(logic.seedActivity(activity, 'box', 's_1', { turn_id: 't2', count: 9, steps: [{ at: 5, tool_name: 'Grep' }] }, later), true);
    assert.equal(logic.activityOf(activity, 'box', 's_1').count, 9);
    assert.equal(logic.seedActivity(activity, 'box', 's_1', null, later), true, 'no Turn in progress');
    assert.equal(logic.activityOf(activity, 'box', 's_1'), null);
  });

  it('says in one line what a tool call acts on', () => {
    const cwd = '/srv/app';
    const step = (tool: string, input: unknown) => logic.activityStep(tool, input, cwd);
    assert.deepEqual(step('Bash', { command: 'git status --short\ngit log -1', description: 'Show status' }),
      { tool: 'Bash', detail: 'git status --short', title: 'Show status\ngit status --short\ngit log -1' });
    assert.equal(step('Read', { file_path: '/srv/app/packages/a.ts' }).detail, 'packages/a.ts');
    assert.equal(step('Read', { file_path: '/etc/hosts' }).detail, '/etc/hosts');
    assert.equal(step('Read', { file_path: '/srv/application/x' }).detail, '/srv/application/x', 'only a real subfolder is shortened');
    assert.equal(step('Edit', { file_path: '/srv/app/b.ts', old_string: 'a', new_string: 'b' }).detail, 'b.ts');
    assert.equal(step('Grep', { pattern: 'turn\\.activity', path: '/srv/app/packages' }).detail, 'turn\\.activity · packages');
    assert.equal(step('Glob', { pattern: '**/*.ts' }).detail, '**/*.ts');
    assert.equal(step('WebSearch', { query: 'node-pty prebuilds' }).detail, 'node-pty prebuilds');
    assert.equal(step('Agent', { description: 'Survey the hooks', subagent_type: 'Explore', prompt: 'long' }).detail, 'Survey the hooks · Explore');
    assert.equal(step('apply_patch', { files: ['/srv/app/a.ts', '/srv/app/b.ts'] }).detail, 'a.ts, b.ts');
    assert.deepEqual(step('mcp__github__get_issue', { number: 12 }), { tool: 'github::get_issue', detail: '12', title: '12' });
    assert.deepEqual(step('TodoWrite', undefined), { tool: 'TodoWrite', detail: '', title: '' });
    assert.equal(step('Skill', { skill: 'review' }).detail, 'review');
    assert.ok(step('Bash', { command: 'x'.repeat(1_000) }).detail.length <= 200);
  });
});

describe('web logic: the stream', () => {
  it('asks for saved activity on opening and resync, and resumes with since and epoch', () => {
    const location = { protocol: 'https:', host: 'hub.example.com:7878' };
    assert.equal(logic.streamUrl(location, null), 'wss://hub.example.com:7878/api/v1/stream?recent=300');
    assert.equal(logic.streamUrl(location, { epoch: 'a b', seq: 12 }), 'wss://hub.example.com:7878/api/v1/stream?recent=300&since=12&epoch=a%20b');
    assert.equal(logic.streamUrl({ protocol: 'http:', host: 'localhost:1' }, null), 'ws://localhost:1/api/v1/stream?recent=300');
  });
});

describe('web files', () => {
  it('has no inline script, handler or style in index.html or the Shell document', () => {
    for (const name of ['index.html', 'shell.html']) {
      const html = webFile(name);
      for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
        assert.match(match[1]!, /\bsrc=/, `${name}: every script must be loaded from a file`);
        assert.equal(match[2]!.trim(), '', `${name}: no inline script body`);
      }
      assert.doesNotMatch(html, /\son[a-z]+\s*=/i, `${name}: no inline event handlers`);
      assert.doesNotMatch(html, /\sstyle\s*=/i, `${name}: no inline style attributes`);
      assert.doesNotMatch(html, /<style\b/i, `${name}: no inline style element`);
    }
  });

  it('never parses a string as markup or code in the page’s script', () => {
    for (const name of ['app.js', 'boot.js', 'logic.js', 'status.js', 'markdown.js', 'sound.js', 'icons.js', 'shells.js', 'shell-bridge.js', 'shell-frame.js']) {
      const source = webFile(name);
      for (const forbidden of [/\binnerHTML\b/, /\bouterHTML\b/, /insertAdjacentHTML/, /document\.write/, /\beval\s*\(/, /new Function\s*\(/]) {
        assert.doesNotMatch(source, forbidden, `${name} uses ${forbidden}`);
      }
    }
  });
});

describe('web logic: status, Nodes and Projects', () => {
  const NOW = 1_790_000_000_000;

  it('shows background resources beside the completed foreground without implying more foreground work', () => {
    const session = { state: 'settled', residency: 'warm', background: { tasks: 1, scheduled: 2, known: true, observed_at: NOW } };
    assert.equal(logic.statusLabel(session).text, 'standing by · Background: 1 tasks · 2 scheduled');
    assert.equal(logic.backgroundLabel({ background: { ...session.background, known: false } }), 'Background status unconfirmed');
    assert.equal(logic.backgroundLabel({ background: { ...session.background, tasks: 0, scheduled: 0 } }), null);
    assert.equal(logic.backgroundLabel({}), null);
    // A stopped child whose report is still on its way to the parent is no longer at work.
    assert.equal(logic.backgroundLabel({ background: { ...session.background, tasks: 0, scheduled: 0, report_pending: true } }), null);
    assert.equal(logic.statusLabel({ ...session, state: 'working', background: { ...session.background, scheduled: 0, report_pending: true } }).text, 'working · Background: 1 tasks · 0 scheduled');
  });

  it('lists the agent\'s background work in Properties, and says when a Node sends counts alone', () => {
    const background = { tasks: 2, scheduled: 1, known: true, observed_at: NOW, details: { at: NOW - 5000,
      tasks: [
        { id: 'b1', kind: 'shell', description: 'Wait for CI', detail: 'gh pr checks 1 --watch', started_at: NOW - 60_000 },
        { id: 'd1', kind: 'other', label: 'dream', description: 'dreaming' },
        { id: 7, kind: 'shell' },
      ],
      scheduled: [{ id: 'c1', schedule: '*/10 * * * *', recurring: true, prompt: 'check' }, { id: 'c2' }],
      omitted: { tasks: 3, scheduled: 0 } } };
    const session = { state: 'settled', residency: 'warm', background };
    assert.deepEqual(logic.backgroundView(session, true), { at: NOW - 5000, tasks: [
      { id: 'b1', kind: 'shell', label: '', description: 'Wait for CI', detail: 'gh pr checks 1 --watch', started_at: NOW - 60_000 },
      { id: 'd1', kind: null, label: 'dream', description: 'dreaming', detail: '', started_at: null },
    ], scheduled: [{ id: 'c1', schedule: '*/10 * * * *', recurring: true, prompt: 'check' }], omitted: { tasks: 3, scheduled: 0 } });
    // A Node that sends counts alone needs updating, while it has work to list.
    const counted = { ...session, background: { tasks: 2, scheduled: 1, known: true, observed_at: NOW } };
    assert.deepEqual(logic.backgroundView(counted, false), { unsupported: true });
    assert.equal(logic.backgroundView(counted, true), null, 'an updated Node whose list has not come');
    assert.equal(logic.backgroundView({ ...counted, background: { ...counted.background, tasks: 0, scheduled: 0 } }, false), null);
    // The process is gone, and its work with it.
    assert.equal(logic.backgroundView({ ...session, residency: 'cold' }, true), null);
    assert.equal(logic.backgroundView({ ...session, state: 'exited' }, true), null);
  });

  it('says what a Session waits on and why it stopped, and that an offline Node\'s may have changed', () => {
    assert.deepEqual(logic.statusLabel({ state: 'parked', residency: 'warm', waiting_on: ['approval'], detail: null, stale: false }), {
      text: 'awaiting your call · needs approval',
      tone: 'waiting',
      title: null,
    });
    assert.equal(logic.statusLabel({ state: 'settled', residency: 'cold', waiting_on: [], detail: 'crashed', stale: false }).tone, 'error');
    assert.equal(logic.statusLabel({ state: 'exited', residency: 'cold', waiting_on: [], detail: 'vanished', stale: false }).text, 'off duty · lost contact');
    const stale = logic.statusLabel({ state: 'working', residency: 'warm', waiting_on: [], detail: null, stale: true });
    assert.equal(stale.tone, 'neutral');
    assert.equal(stale.text, english.t('web.sessions.lastKnown', { status: 'working' }));
    // A Hub older than these fields: the state alone.
    assert.equal(logic.statusLabel({ state: 'working', residency: 'warm' }).text, 'working');
  });

  it('does not present an unread result as a request for an answer or hide a real pending request', () => {
    const result = { state: 'parked', runtime_state: 'settled', unread_result: 'result-1' };
    assert.deepEqual(logic.statusLabel(result), { text: english.t('web.sessions.unreadResult'), tone: 'unread', title: null });
    assert.equal(logic.statusLabel({ ...result, detail: 'failed' }).tone, 'error');
    assert.equal(logic.statusLabel({ ...result, waiting_on: ['approval'] }).tone, 'waiting');
    const plan = { ...result, parked_on: ['plan-backing-request'] };
    assert.equal(logic.statusLabel({ ...plan, plan_confirmation: { state: 'pending' } }).tone, 'waiting');
    assert.equal(logic.statusLabel({ ...plan, plan_confirmation: { state: 'submitting' } }).tone, 'working');
  });

  it('counts Sessions as chips, what waits on the Operator first', () => {
    const chips = logic.countChips({ total: 5, states: { settled: 2, parked: 1, exited: 2 }, details: { crashed: 1, vanished: 2 }, stale: 0 });
    assert.deepEqual(
      chips.map((chip: { key: string; tone: string; text: string }) => [chip.key, chip.tone, chip.text]),
      [
        ['parked', 'attention', 'awaiting your call 1'],
        ['settled', 'quiet', 'standing by 2'],
        ['exited', 'quiet', 'off duty in the last day 2'],
        ['crashed', 'error', 'crashed 1'],
        ['vanished', 'quiet', 'lost contact 2'],
      ],
    );
    assert.deepEqual(logic.countChips(undefined), []);
  });
});


it('shows recovery ahead of an old failure and records recovery history without another user prompt', () => {
  const session = { state: 'settled', origin: 'daemon', detail: 'failed', parked_on: [], recovery: { recovery_id: 'r1', turn_id: 't1', status: 'needs_confirmation', reason: 'write_outcome_uncertain', attempts: 1 } };
  const status = logic.statusLabel(session);
  assert.equal(status.text, english.t('recovery.needs_confirmation'));
  assert.equal(status.tone, 'waiting');
  assert.equal(logic.statusLabel(session, false).tone, 'neutral');
  assert.equal(logic.statusLabel({ ...session, recovery: { ...session.recovery, status: 'blocked', reason: 'skills.changed' } }).title, english.t('skills.changed'));
  assert.equal(logic.canContinue(session), false);
  const lines = logic.historyLines([{ kind: 'recovery', at: 1, turn_id: 't1', status: 'resumed', reason: 'runtime_restart' }]);
  assert.equal(lines[0].role, 'event');
  assert.equal(lines[0].text, english.t('recovery.resumed'));
});

describe('web logic: Interns in the Workspace', () => {
  const intern = (id: string, extra: Record<string, unknown> = {}) => ({
    node: 'node-a', session_id: id, project: 'app', cwd: '/work/app', origin: 'daemon', state: 'settled', runtime_state: 'settled',
    parked_on: [], waiting_on: [], unread_result: null, created_at: 10, last_activity_at: 10, ...extra,
  });
  const sessions = [
    intern('busy-late', { state: 'working', runtime_state: 'working', created_at: 30, last_activity_at: 99 }),
    intern('busy-early', { state: 'working', runtime_state: 'working', created_at: 20, last_activity_at: 98 }),
    intern('reported', { state: 'parked', unread_result: 'r1', last_turn: { at: 40, outcome: 'completed' } }),
    intern('asked'),
    intern('side', { side_of: 'asked', state: 'parked', runtime_state: 'parked', waiting_on: ['approval'] }),
    intern('subagents', { background: { known: true, tasks: 2, scheduled: 0 } }),
    intern('cron', { background: { known: true, tasks: 0, scheduled: 1 } }),
    intern('idle'),
    intern('gone', { state: 'exited', runtime_state: 'exited' }),
    intern('shelved', { unread_result: 'r2', archived_at: 5 }),
    intern('scratch', { state: 'working', runtime_state: 'working', project: '/srv/scratch', cwd: '/srv/scratch' }),
    intern('elsewhere', { node: 'node-b', state: 'working', runtime_state: 'working' }),
  ];
  const requests = [{ node: 'node-a', session_id: 'side', approval_id: 'a1', kind: 'approval', requested_at: 60 }];
  const projects = [{ name: 'app', cwd: '/work/app' }];
  const rows = (list: any[]) => list.map((entry) => [entry.session.session_id, entry.mark.tone]);

  it('lists a request first, then a report, work and background work, with a side chat\'s request on its Intern', () => {
    const listing = logic.workspaceInterns('node-a', sessions, requests, projects);
    // Work keeps its creation order however much it says, so its row never jumps.
    assert.deepEqual(rows(listing.byProject.get('app')), [
      ['asked', 'waiting'], ['reported', 'unread'], ['busy-early', 'working'], ['busy-late', 'working'], ['subagents', 'settled'],
    ]);
    assert.deepEqual(listing.folders.map((folder: any) => [folder.name, rows(folder.interns)]), [['scratch', [['scratch', 'working']]]]);
    assert.equal(listing.entries.length, 6);
    const failed = logic.internMark(intern('broke', { state: 'parked', unread_result: 'r3', detail: 'failed', last_turn: { at: 41, outcome: 'failed' } }));
    assert.deepEqual([failed.group, failed.tone], [1, 'error']);
  });

  it('keeps the open Intern where it was first listed, by its state, and greys an offline Leader\'s', () => {
    const listing = logic.workspaceInterns('node-a', sessions, [], projects, { session_id: 'idle', group: 1, at: 41 });
    const kept = listing.byProject.get('app').find((entry: any) => entry.session.session_id === 'idle');
    assert.deepEqual(rows(listing.byProject.get('app')).slice(0, 2), [['reported', 'unread'], ['idle', 'settled']]);
    assert.equal(kept.mark.resting, true);
    assert.equal(kept.mark.word, english.t('common.state.settled'));
    // An archived Intern is never kept, open or not.
    assert.equal(logic.workspaceInterns('node-a', sessions, [], projects, { session_id: 'shelved', group: 1, at: 1 }).entries.length, 5);
    const offline = logic.internMark(intern('away', { state: 'working', runtime_state: 'working', stale: true }));
    assert.deepEqual([offline.group, offline.tone, offline.stale], [2, 'neutral', true]);
  });

  it('lists the pinned ones over the Leaders and not again under them, and none of it hides what awaits the Boss', () => {
    const find = (node: string, id: string) => sessions.find((session) => session.node === node && session.session_id === id);
    const pins = new Map([['node-a', 'idle'], ['node-a', 'shelved'], ['node-a', 'asked'], ['node-b', 'elsewhere']].map(([node, id]) => [`${node}\u0000${id}`, find(node!, id!)]));
    const asked = logic.requestsByIntern(requests, { now: 100, known: find });
    // Its side chat's request is on the pinned one; an archived one is not listed.
    assert.deepEqual(rows(logic.pinnedInterns(pins, asked)), [['idle', 'settled'], ['asked', 'waiting'], ['elsewhere', 'working']]);
    const tree = logic.workspaceInterns('node-a', sessions, requests, projects, { session_id: 'idle', group: 1, at: 41 }, pins);
    assert.deepEqual(rows(tree.byProject.get('app')), [['reported', 'unread'], ['busy-early', 'working'], ['busy-late', 'working'], ['subagents', 'settled']]);
    const list = logic.inListOrder([...sessions.filter((session: any) => !session.side_of), intern('parked', { state: 'parked', runtime_state: 'parked', waiting_on: ['approval'] })],
      'unarchived', { requests: asked, pins });
    assert.deepEqual(list.slice(0, 5).map((session: any) => session.session_id), ['asked', 'parked', 'idle', 'elsewhere', 'reported']);
  });
});

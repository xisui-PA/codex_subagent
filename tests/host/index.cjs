const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs/promises');
const { createHash, randomUUID } = require('node:crypto');
const vscode = require('vscode');

exports.run = async () => {
  const manifest = JSON.parse(await fs.readFile(path.join(process.env.CODEX_TEST_REPOSITORY, 'package.json'), 'utf8'));
  const extensionId = (manifest.publisher + '.' + manifest.name).toLowerCase();
  assert.equal(manifest.contributes.commands.find(command => command.command === 'codexSubagent.deleteTask')?.title, 'Delete Task');
  assert.equal(manifest.contributes.commands.find(command => command.command === 'codexSubagent.deleteTeam')?.title, 'Delete Team');
  const boardMenus = manifest.contributes.menus['view/item/context'];
  assert.ok(boardMenus.some(entry => entry.command === 'codexSubagent.deleteTask' && entry.when === 'view == codexSubagent.taskBoard && viewItem == boardTask'), 'Task delete menu must target board tasks');
  assert.ok(boardMenus.some(entry => entry.command === 'codexSubagent.deleteTeam' && entry.when === 'view == codexSubagent.taskBoard && viewItem == boardTeam'), 'Team delete menu must target board teams');
  assert.equal(manifest.contributes.commands.find(command => command.command === 'codexSubagent.cleanupWorkers')?.title, 'Delete Workers...');
  assert.equal(manifest.contributes.commands.find(command => command.command === 'codexSubagent.deleteSelectedWorkers')?.title, 'Delete Selected Workers');
  assert.equal(manifest.contributes.commands.find(command => command.command === 'codexSubagent.deleteGroupWorkers')?.title, 'Delete Workers in This Group...');
  assert.ok(boardMenus.some(entry => entry.command === 'codexSubagent.deleteSelectedWorkers' && entry.when === 'view == codexSubagent.workers && viewItem =~ /^worker(Running|Completed|Resumable)$/'), 'Selected-worker delete must target explicit worker rows only');
  assert.ok(boardMenus.some(entry => entry.command === 'codexSubagent.deleteGroupWorkers' && entry.when === 'view == codexSubagent.workers && viewItem == workerGroup'), 'Group delete must target actual parent group rows');
  const extension = vscode.extensions.getExtension(extensionId);
  assert.ok(extension, 'Development extension must be loaded');
  const api = await extension.activate();
  await vscode.commands.executeCommand('codexSubagent.diagnostics');
  const diagnostic = JSON.parse(vscode.window.activeTextEditor.document.getText());
  assert.ok(diagnostic.codexConfig.startsWith(process.env.CODEX_HOME), 'Must use the isolated test config');
  const commands = await vscode.commands.getCommands(true);
  for (const name of ['setup', 'checkConnection', 'diagnostics', 'retryHost', 'sendMessage', 'resumeWorker', 'deleteWorker', 'deleteSelectedWorkers', 'deleteGroupWorkers', 'cleanupWorkers', 'revokeShellApproval', 'deleteTask', 'deleteTeam']) { assert.ok(commands.includes('codexSubagent.' + name), name); }
  if (process.env.CODEX_TEST_SCENARIO !== 'workspace') {
    assert.ok(diagnostic.startupError, 'Empty-window diagnostics must remain available');
    await assert.rejects(api.invoke('subagent_health', {}), /trusted|workspace|host/i);
  } else {
    assert.equal(diagnostic.startupError, null);
    const health = JSON.parse((await api.invoke('subagent_health', {})).content[0].text);
    assert.equal(health.ready, true); assert.ok(health.capabilities.includes('read_file'));
    assert.ok(!health.capabilities.includes('write_file'));
    // Feature defaults: the manifest declares enabled defaults for all six flags
    // and the storage ceiling in MB; the isolated host profile starts with no
    // User override, so the live readers must resolve to those defaults.
    const declared = manifest.contributes.configuration.properties;
    const defaultOf = name => declared['codexSubagent.' + name].default;
    for (const name of ['taskBoard.enabled', 'taskBoard.messaging.enabled', 'isolatedViews.enabled', 'isolatedViews.runners.enabled', 'isolatedViews.integration.enabled', 'resources.enabled']) {
      assert.equal(defaultOf(name), true, name + ' must declare an enabled default');
      assert.equal(vscode.workspace.getConfiguration('codexSubagent').get(name), true, name + ' must resolve to its default without a User override');
    }
    assert.equal(defaultOf('resources.storageMB'), 8192, 'the storage ceiling is advertised in MB');
    // Without a User override the board and mail are live: absent means default.
    assert.equal(health.taskBoard.enabled, true, 'The task board must be enabled by default without a User override');
    const unknownTeamId = randomUUID().replaceAll('-', '');
    const boardCall = async (name, args) => JSON.parse((await api.invoke(name, { ownerId: 'host-smoke', ...args })).content[0].text);
    const mailList = async args => boardCall('subagent_mailbox_list', { teamId: unknownTeamId, ...args });
    assert.deepEqual((await boardCall('subagent_team_list')).teams, [], 'Board calls must answer by default');
    assert.equal((await mailList()).error?.code, 'not_found', 'Default-enabled mailbox must reach the live lookup for an unknown team');
    const boardSetting = vscode.workspace.getConfiguration('codexSubagent');
    // Explicit User false opts out: the board refuses every call again and the
    // board flag alone cannot carry mail.
    await boardSetting.update('taskBoard.enabled', false, vscode.ConfigurationTarget.Global);
    await boardSetting.update('taskBoard.messaging.enabled', false, vscode.ConfigurationTarget.Global);
    try {
      assert.equal(JSON.parse((await api.invoke('subagent_health', {})).content[0].text).taskBoard.enabled, false, 'The explicit User opt-out must reach the host live');
      assert.match((await boardCall('subagent_team_list')).error.code, /feature_disabled/, 'A User-disabled board must refuse calls');
      assert.match((await mailList()).error.code, /feature_disabled/, 'A User-disabled mailbox must refuse calls');
    } finally {
      await boardSetting.update('taskBoard.enabled', undefined, vscode.ConfigurationTarget.Global);
    }
    // Re-enabling the board while mail stays explicitly false proves the child
    // disable is honored: board calls answer, mail stays refused.
    assert.equal(JSON.parse((await api.invoke('subagent_health', {})).content[0].text).taskBoard.enabled, true, 'The re-enabled board must reach the host live');
    assert.deepEqual((await boardCall('subagent_team_list')).teams, [], 'The re-enabled board must answer');
    assert.match((await mailList()).error.code, /feature_disabled/, 'Mail must stay refused while its own setting is explicitly false');
    await boardSetting.update('taskBoard.messaging.enabled', undefined, vscode.ConfigurationTarget.Global);
    assert.equal((await mailList()).error?.code, 'not_found', 'Removing the explicit false restores the default-enabled live mailbox lookup');
    const boardTeam = await boardCall('subagent_team_create', { requestId: randomUUID(), name: 'Host smoke team', description: 'Host smoke board' });
    const boardTask = await boardCall('subagent_task_create', { requestId: randomUUID(), teamId: boardTeam.id, title: 'Host smoke task', description: 'Host smoke work', acceptanceCriteria: ['literal <script> criterion'] });
    await vscode.commands.executeCommand('codexSubagent.openBoardRecord', { workspaceRoot: await fs.realpath(process.env.CODEX_TEST_WORKSPACE), teamId: boardTeam.id, taskId: boardTask.id });
    const record = vscode.window.activeTextEditor.document;
    assert.equal(record.uri.scheme, 'codex-task-board-record', 'Full records open through the read-only board scheme');
    const recordJson = JSON.parse(record.getText());
    assert.equal(recordJson.task.id, boardTask.id);
    assert.deepEqual(recordJson.task.acceptanceCriteria, ['literal <script> criterion'], 'Full criteria stay literal in the record');
    assert.equal(recordJson.task.history.lastSequence >= 1, true, 'The full record keeps its transition history');
    assert.equal(recordJson.team.coordinatorOwnerId, 'host-smoke', 'The record came from the trusted coordinator identity');
    // Mail reads live from the User setting: the coordinator reads the fresh team
    // immediately, with an empty page and the initial cursor.
    const mailPage = await mailList({ teamId: boardTeam.id });
    assert.equal(mailPage.error, undefined, 'Mailbox reads must answer live while mail is enabled');
    assert.equal(mailPage.teamId, boardTeam.id);
    assert.deepEqual(mailPage.messages, [], 'A freshly created team has no mail');
    assert.equal(mailPage.nextCursor, 0, 'A fresh mailbox starts at cursor 0');
    // The flag is honored only from User Settings: a checkout that names it in
    // its own workspace settings must stay inert while the User value is off.
    await boardSetting.update('taskBoard.messaging.enabled', false, vscode.ConfigurationTarget.Global);
    const workspaceSettings = path.join(process.env.CODEX_TEST_WORKSPACE, '.vscode', 'settings.json');
    await fs.mkdir(path.dirname(workspaceSettings), { recursive: true });
    await fs.writeFile(workspaceSettings, JSON.stringify({ 'codexSubagent.taskBoard.enabled': true, 'codexSubagent.taskBoard.messaging.enabled': true }));
    try {
      assert.match((await mailList({ teamId: boardTeam.id })).error.code, /feature_disabled/, 'A workspace override must not activate mail');
    } finally {
      await fs.rm(path.dirname(workspaceSettings), { recursive: true, force: true });
      await boardSetting.update('taskBoard.messaging.enabled', undefined, vscode.ConfigurationTarget.Global);
    }
    // A User-level disable still wins over a repository that names the flag true.
    await boardSetting.update('taskBoard.enabled', false, vscode.ConfigurationTarget.Global);
    await fs.mkdir(path.dirname(workspaceSettings), { recursive: true });
    await fs.writeFile(workspaceSettings, JSON.stringify({ 'codexSubagent.taskBoard.enabled': true }));
    try {
      assert.equal(JSON.parse((await api.invoke('subagent_health', {})).content[0].text).taskBoard.enabled, false, 'A repository true must not override the User opt-out');
      assert.match((await boardCall('subagent_task_get', { id: boardTask.id })).error.code, /feature_disabled/, 'Disabling must refuse board calls again');
    } finally {
      await fs.rm(path.dirname(workspaceSettings), { recursive: true, force: true });
      await boardSetting.update('taskBoard.enabled', undefined, vscode.ConfigurationTarget.Global);
    }
    assert.equal(JSON.parse((await api.invoke('subagent_health', {})).content[0].text).taskBoard.enabled, true, 'The isolated profile is back to the default-enabled board');
    await vscode.workspace.getConfiguration('codexSubagent').update('models', { fake: { allowWrite: true } }, vscode.ConfigurationTarget.Global);
    assert.ok(JSON.parse((await api.invoke('subagent_health', {})).content[0].text).capabilities.includes('write_file'));
    await vscode.workspace.getConfiguration('codexSubagent').update('models', {}, vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('codexSubagent.register');
    const config = await fs.readFile(path.join(process.env.CODEX_HOME, 'config.toml'), 'utf8');
    assert.ok(config.includes('mcp_servers.codex_subagent'));
    await vscode.commands.executeCommand('codexSubagent.checkConnection');
    const connection = JSON.parse(vscode.window.activeTextEditor.document.getText());
    assert.equal(connection.handshake, 'passed'); assert.equal(connection.host.ready, true);
    const { WorkerPanel } = require(path.join(process.env.CODEX_TEST_REPOSITORY, '.test-build', 'panel.js'));
    const panel = new WorkerPanel('Render test', async () => {}, () => {});
    const now = new Date().toISOString();
    const completedWorker = { id: 'example', title: '<script>literal title</script>', model: { id: 'fake', name: 'Fake' }, state: 'completed', permission: 'read-only', revision: 1, createdAt: now, updatedAt: now, turns: [{ id: 'turn', input: 'Task', output: 'Result', state: 'completed', tools: [] }], messages: [] };
    // Register the listener before updating so a fast first render cannot be missed.
    const nextRender = update => {
      const rendered = new Promise(resolve => {
        const disposable = panel.panel.webview.onDidReceiveMessage(message => { if (message.action === 'rendered') { disposable.dispose(); resolve(message); } });
      });
      update();
      let timeout;
      const guard = new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('Worker webview did not render')), 20_000); });
      return Promise.race([rendered, guard]).finally(() => clearTimeout(timeout));
    };
    try {
      const renderedState = await nextRender(() => panel.update(completedWorker, []));
      assert.equal(renderedState.title, '<script>literal title</script>');
      // No eligible models are supplied here, so model recovery stays disabled.
      assert.equal(renderedState.resumeEnabled, false, 'No eligible models must disable model recovery');
      // Same completed worker, now with eligible models and a newer revision, must
      // offer the model switch / optional follow-up recovery path.
      const switchable = await nextRender(() => panel.update({ ...completedWorker, revision: 2 }, [{ id: 'fake', name: 'Fake' }, { id: 'fake/other', name: 'Fake Other' }]));
      assert.equal(switchable.title, '<script>literal title</script>');
      assert.equal(switchable.resumeEnabled, true, 'Completed workers must offer model switching or a follow-up when an eligible model exists');
    } finally { panel.dispose(); }
    {
      // Command approval layout inspection in a real webview. The command is
      // never executed; the request is always aborted and the service disposed.
      const { CommandApprovals } = require(path.join(process.env.CODEX_TEST_REPOSITORY, '.test-build', 'command-approval.js'));
      const approvals = new CommandApprovals();
      const controller = new AbortController();
      const hostile = '<script>window.__pwned=true</script><img src=x onerror=window.__pwned=true>&amp;';
      const command = '\n' + '$ ls -la\n' + [hostile, 'echo hostile', 'printf "a" && printf "b" || true; sleep 0\n'].concat(Array.from({ length: 200 }, (_, i) => `echo line-${i}`)).join('\n');
      const cwd = '/tmp/' + 'approval-depth/'.repeat(200) + 'nested/very/long/working/directory/with/a/rather/long/terminal/segment';
      const promise = approvals.request(command, cwd, controller.signal);
      try {
        const entry = approvals['pending'].values().next().value;
        const webviewPanel = entry.panel;
        const inspected = new Promise((resolve, reject) => {
          const disposable = webviewPanel.webview.onDidReceiveMessage(message => { if (message.action === 'approval-layout-test') { disposable.dispose(); resolve(message); } else if (message.action === 'run' || message.action === 'cancel') { reject(new Error('Unexpected approval decision message: ' + message.action)); } });
        });
        const injection = `\nconst s=document.createElement('div');s.id='__approvalLayoutSentinel';document.body.appendChild(s);\nrequestAnimationFrame(()=>{requestAnimationFrame(()=>{\nconst body=document.body;\nbody.style.height='220px';body.style.width='280px';\nconst rect=el=>{const r=el.getBoundingClientRect();return{x:r.x,y:r.y,width:r.width,height:r.height};};\nconst main=document.querySelector('main');\nvscode.postMessage({action:'approval-layout-test',command:document.getElementById('command').textContent,cwd:document.getElementById('cwd').textContent,sentinel:!!document.getElementById('__approvalLayoutSentinel'),body:rect(body),header:rect(document.querySelector('header')),main:rect(main),mainClientHeight:main.clientHeight,mainScrollHeight:main.scrollHeight,runBtn:rect(document.getElementById('runBtn')),cancelBtn:rect(document.getElementById('cancelBtn')),sessionBtn:rect(document.getElementById('sessionBtn'))});\n});});\n`;
        const baseHtml = webviewPanel.webview.html;
        const lastScriptClose = baseHtml.lastIndexOf('</script>');
        assert.ok(lastScriptClose > 0, 'Approval html must contain its same-nonce script');
        webviewPanel.webview.html = baseHtml.slice(0, lastScriptClose) + injection + baseHtml.slice(lastScriptClose);
        let layout; let layoutTimeout;
        try {
          layout = await Promise.race([inspected, new Promise((_, reject) => { layoutTimeout = setTimeout(() => reject(new Error('Approval webview did not report its layout')), 20_000); })]);
        } finally { clearTimeout(layoutTimeout); controller.abort(); }
        assert.equal(layout.command, command, 'The exact command, including its leading newline, must render literally');
        assert.equal(layout.cwd, cwd, 'The full working directory must render literally');
        assert.equal(layout.sentinel, true, 'Test injection must have run in the page');
        assert.ok(!baseHtml.includes('__approvalLayoutSentinel'));
        const body = layout.body;
        assert.ok(body.width === 280 && body.height === 220, 'Bounded body size');
        assert.ok(layout.header.height <= body.height * 0.4 + 1, 'Header must stay within its 40% bound');
        assert.ok(layout.mainClientHeight > 0, 'Command area must have positive height');
        assert.ok(layout.mainScrollHeight > layout.mainClientHeight, 'Command area must scroll for long commands');
        for (const label of ['runBtn', 'cancelBtn', 'sessionBtn']) {
          const btn = layout[label];
          assert.ok(btn.width > 0 && btn.height > 0, label + ' must be visible');
          assert.ok(btn.x >= body.x - 1 && btn.y >= body.y - 1 && btn.x + btn.width <= body.x + body.width + 1 && btn.y + btn.height <= body.y + body.height + 1, label + ' must sit fully inside the bounded body');
        }
        assert.equal(await promise, false, 'Aborted approval must resolve denied');
        assert.equal(approvals['pending'].size, 0);
      } finally { controller.abort(); approvals.dispose(); }
    }
    const { applyEditorChange } = require(path.join(process.env.CODEX_TEST_REPOSITORY, '.test-build', 'editor.js'));
    const file = path.join(process.env.CODEX_TEST_WORKSPACE, 'editor.txt');
    await fs.writeFile(file, 'initial');
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
    const editor = await vscode.window.showTextDocument(document);
    const hash = text => createHash('sha256').update(text).digest('hex');
    const change = (before, after) => ({ id: randomUUID(), path: file, kind: 'write', state: 'pending', createdAt: new Date().toISOString(), before, after });
    await applyEditorChange(change('initial', 'worker change'), hash('initial'));
    assert.equal(await fs.readFile(file, 'utf8'), 'worker change');
    await vscode.commands.executeCommand('undo');
    assert.equal(document.getText(), 'initial', 'Worker edits must enter native undo history');
    await document.save();
    await editor.edit(builder => builder.insert(new vscode.Position(0, 0), 'user unsaved\n'));
    const before = document.getText();
    await applyEditorChange(change(before, before + '\nworker addition'), hash(before));
    assert.equal(document.isDirty, true, 'Pre-existing dirty buffers stay unsaved');
    assert.equal(await fs.readFile(file, 'utf8'), 'initial');
    await vscode.commands.executeCommand('undo');
    assert.equal(document.getText(), before);
    await assert.rejects(applyEditorChange(change(before, 'stale'), hash('old data')), { code: 'file_conflict' });

    // Exercise the complete tool -> editor save -> durable snapshot -> revert
    // path with a real save participant, not just an editor adapter mock.
    const { WorkerBroker, unpack } = require(path.join(process.env.CODEX_TEST_REPOSITORY, '.test-build', 'runtime.js'));
    const { defaults } = require(path.join(process.env.CODEX_TEST_REPOSITORY, '.test-build', 'engine.js'));
    const { openText } = require(path.join(process.env.CODEX_TEST_REPOSITORY, '.test-build', 'editor.js'));
    const root = await fs.realpath(process.env.CODEX_TEST_WORKSPACE);
    const formatted = path.join(root, 'saved.txt'); await fs.writeFile(formatted, 'initial');
    // Compare VS Code identities, never a raw Node path: Uri.fsPath normalizes
    // Windows drive-letter case, so a realpath string would not match.
    const formattedUri = vscode.Uri.file(formatted);
    const formattedDocument = await vscode.workspace.openTextDocument(formattedUri);
    await vscode.window.showTextDocument(formattedDocument);
    // The editor may use CRLF; derive the newline once and reuse it everywhere.
    const newline = formattedDocument.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
    let participantRuns = 0;
    const participant = vscode.workspace.onWillSaveTextDocument(event => {
      if (event.document.uri.toString() !== formattedUri.toString()) {
        return;
      }
      if (event.document.getText().endsWith(`${newline}save participant`)) {
        return;
      }
      participantRuns++;
      event.waitUntil(Promise.resolve([vscode.TextEdit.insert(event.document.positionAt(event.document.getText().length), `${newline}save participant`)]));
    });
    const fake = { id: 'fake', name: 'Fake', vendor: 'test', family: 'test', version: '1', maxInputTokens: 100000 };
    // Use real VS Code response classes with a fake transport. Modern built-in
    // BYOK providers emit these usage footers even on successful tool rounds.
    const { VscodeProvider } = require(path.join(process.env.CODEX_TEST_REPOSITORY, '.test-build', 'vscode-provider.js'));
    const adapter = new VscodeProvider({});
    adapter.resolve = async () => ({ sendRequest: async () => ({ stream: (async function* () {
      if (typeof vscode.LanguageModelThinkingPart === 'function') { yield new vscode.LanguageModelThinkingPart('internal reasoning'); }
      yield new vscode.LanguageModelToolCallPart('read', 'read_file', { path: 'AGENTS.md' });
      yield new vscode.LanguageModelDataPart(Buffer.from('private continuation'), 'stateful_marker');
      yield new vscode.LanguageModelDataPart(Buffer.from('{"completion_tokens":42}'), 'usage');
    })() }) });
    const responseParts = [];
    for await (const part of adapter.stream(fake, [], [], new AbortController().signal)) { responseParts.push(part); }
    assert.deepEqual(responseParts, [{ type: 'call', id: 'read', name: 'read_file', input: { path: 'AGENTS.md' } }]);
    const storage = path.join(process.env.CODEX_HOME, 'save-test');
    const broker = new WorkerBroker({ storage, registry: path.join(storage, 'bridges'), roots: [root], identity: 'save-test',
      provider: { models: async () => [fake], countTokens: async () => 10, async *stream(_model, messages) {
        if (messages.at(-1).parts[0].type === 'result') { yield { type: 'text', text: 'done' }; }
        else { yield { type: 'call', id: 'write', name: 'write_file', input: { path: 'saved.txt', content: 'worker text', expectedHash: hash('initial') } }; }
      } }, settings: () => ({ ...defaults, models: { [fake.id]: { allowWrite: true, numSessions: 1 } } }),
      files: { canWrite: () => true, allowShell: () => false, readOpenText: file => openText(file)?.getText(), applyChange: applyEditorChange }, onChange() {}, onError() {} });
    try {
      await broker.start();
      const spawned = unpack(await broker.invoke(root, 'subagent_spawn', { requestId: 'saved', task: 'Write', permission: 'workspace-write' }));
      const waited = unpack(await broker.invoke(root, 'subagent_wait', { ids: [spawned.id], timeoutMs: 5000 }));
      assert.equal(waited.workers[0].state, 'completed');
      const session = await broker.session(root, spawned.id);
      const expected = `worker text${newline}save participant`;
      assert.equal(participantRuns >= 1, true, 'The save participant must actually run');
      assert.equal(await fs.readFile(formatted, 'utf8'), expected);
      assert.equal(JSON.parse(session.messages.find(m => m.parts[0].type === 'result').parts[0].text).hash, hash(expected));
      const snapshot = unpack(await broker.invoke(root, 'ui_change', { id: spawned.id, changeId: session.changes[0].id }));
      assert.equal(snapshot.after, expected); assert.equal(snapshot.state, 'applied');
      participant.dispose();
      unpack(await broker.invoke(root, 'ui_revert', { id: spawned.id, changeId: session.changes[0].id }));
      assert.equal(await fs.readFile(formatted, 'utf8'), 'initial');
    } finally { participant.dispose(); await broker.close(); }
    // The integrated governed parallel workflow in this same real host: the
    // compiled real broker over real VS Code editor buffers, plus the live
    // extension API wiring. See tests/host/parallel-workflow.cjs for exactly
    // which parts are real VS Code APIs and which parts are scripted model
    // output. Only the MODEL and the fixture-scoped approval POLICY are scripted.
    await require(path.join(__dirname, 'parallel-workflow.cjs')).run({ api, repository: process.env.CODEX_TEST_REPOSITORY });
  }
  console.log(`HOST_TEST_PASS:${process.env.CODEX_TEST_SCENARIO}`);
};

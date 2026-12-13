// Browser-only adapter. Never edit, save or open a source project through the host.
export function watchCanvas({ host, post, toast, reset, refresh, track }) {
  const $ = (id) => document.getElementById(id);
  let binding = null,
    selection = [],
    revision = 0;
  const paths = ['copilotNewDir', 'copilotOldPath', 'copilotRulesPath', 'copilotStlPath'];
  const status = (text) => {
    $('liveState').textContent = text;
  };
  function invalidate(message) {
    revision++;
    if (binding) binding.stale = true;
    reset();
    status(message);
  }
  function unbind() {
    if (binding) paths.forEach((id, i) => ($(id).value = binding.saved[i]));
    binding = null;
    $('copilotNewDir').readOnly = false;
    $('releaseCanvas').hidden = true;
    $('btnRunCopilotScenario').disabled = false;
    $('copilotScenarioSelect').closest('details').open = true;
    invalidate('已解除绑定 · 使用工程设置中的文件');
  }
  async function bind() {
    if (!host) return toast('请从嘉立创打开助手');
    try {
      const projectUuid = (await host.dmt_Project.getCurrentProjectInfo())?.uuid;
      const pcbUuid = (await host.dmt_SelectControl.getCurrentDocumentInfo())?.uuid;
      const { binding: next } = await post('/api/studio/bind', { projectUuid, pcbUuid });
      const saved = binding?.saved ?? paths.map((id) => $(id).value);
      const same = binding?.projectUuid === projectUuid && binding?.pcbUuid === pcbUuid;
      invalidate('正在绑定');
      binding = { ...next, saved };
      if (!same) for (const id of paths) $(id).value = '';
      $('copilotNewDir').value = next.newProjectDir;
      $('copilotNewDir').readOnly = true;
      $('releaseCanvas').hidden = false;
      $('btnRunCopilotScenario').disabled = true;
      $('copilotScenarioSelect').closest('details').open = false;
      status('已绑定已保存的 ' + next.newPcbMember + ' · 所有修改仅写入副本');
      await refresh();
    } catch (error) {
      invalidate(error.message);
    }
  }
  $('bindCanvas').onclick = () => track(bind);
  $('releaseCanvas').onclick = unbind;
  for (const [id, question] of [
    ['askSelection', '只读解释选中图元、网络与尺寸。'],
    ['routePins', '请为选中的两个同网焊盘布线'],
    ['pinHole', ''],
  ]) {
    if(!$(id))continue;
    $(id).onclick = () => {
      if (!binding || binding.stale || !selection.length) return toast('请在画板中选中图元并绑定');
      const input = $('copilotTask');
      input.value = question || '将安装孔 ' + selection[0] + ' 移至 (X, Y) mm';
      input.oninput();
      input.focus();
      if (!question) input.setSelectionRange(input.value.indexOf('X,'), input.value.indexOf(')'));
    };
  }
  if (host) {
    const events = host.pcb_Event,
      ids = [];
    const listen = (method, name, fn) => {
      const id = 'pcb_fit_' + name;
      try {
        if (!events?.[method]) return;
        events[method](id, 'all', fn);
        ids.push(id);
      } catch {
        /* Some clients do not expose beta events. Binding is revalidated on the server. */
      }
    };
    listen('addPrimitiveEventListener', 'change', () => {
      if (binding && !binding.stale) invalidate('图元已变更，请保存并重新绑定');
    });
    listen('addRealTimeDrcResultEventListener', 'drc', (_, results) => {
      if (binding && !binding.stale && Array.isArray(results))
        status('实时 DRC 通知 · ' + results.length + ' 条，交付时将完整复查');
    });
    const watcher = setInterval(() => {
      if (!document.hidden) refresh();
    }, 1100);
    window.addEventListener(
      'pagehide',
      () => {
        clearInterval(watcher);
        for (const id of ids)
          try {
            events.removeEventListener(id);
          } catch {}
      },
      { once: true }
    );
  }
  return {
    boardSha: () => binding?.stale ? null : binding?.expectedSha256,
    selected:()=>[...selection],bind,
    paths,
    observe(proj, doc, ids = []) {
      if (
        binding &&
        !binding.stale &&
        (proj?.uuid !== binding.projectUuid ||
          doc?.uuid !== binding.pcbUuid ||
          doc?.parentProjectUuid !== binding.projectUuid)
      )
        invalidate('图页已切换，请保存并重新绑定');
      selection = ids;
    },
    snapshot() {
      if (binding?.stale) throw new Error('板子已变更，请保存并重新绑定');
      if (host && !binding) throw new Error('请先绑定当前 PCB');
      const at = revision, selectedIds = [...selection];
      const check = () => {
        if (revision !== at || selection.length !== selectedIds.length || selection.some(id => !selectedIds.includes(id)))
          throw new Error('图页或选区已变更，请重读画板、重新绑定并定位选区');
      };
      if (!binding) return { check };
      const { sessionId, projectUuid, pcbUuid, expectedSha256 } = binding;
      return { binding: { sessionId, projectUuid, pcbUuid, expectedSha256, selectedIds }, check };
    },
  };
}

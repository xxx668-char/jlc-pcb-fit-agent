const windowId = 'jlc-pcb-fit-agent-workbench';

export function activate() {}

export async function openFitWorkbench() {
  if (await eda.sys_IFrame.isIFrameAlreadyExist(windowId)) {
    return eda.sys_IFrame.showIFrame(windowId);
  }
  return eda.sys_IFrame.openIFrame('/iframe/index.html', 1180, 740, windowId, {
    title: 'JLC-PCB-Fit v0.5 · AI Agent 板壳副驾与门禁工作台',
    maximizeButton: true,
  });
}

export async function clearMarkers() {
  try {
    await eda.dmt_EditorControl.removeIndicatorMarkers();
    eda.sys_Message.showToastMessage('已清除 PCB 画布高亮标记', 'success', 2);
  } catch (err) {
    eda.sys_Message.showToastMessage(`清除标记失败：${err?.message || err}`, 'error', 3);
  }
}

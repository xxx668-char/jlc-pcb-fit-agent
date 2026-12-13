const windowId = 'jlc-pcb-fit-agent-workbench';

export function activate() {}

export async function openFitWorkbench() {
  if (await eda.sys_IFrame.isIFrameAlreadyExist?.(windowId)) {
    return eda.sys_IFrame.showIFrame(windowId);
  }
  return eda.sys_IFrame.openIFrame('/iframe/index.html', 390, 720, windowId, {
    title: 'AI 改板助手',
    maximizeButton: true,
    minimizeButton: true,
    minimizeStyle: 'collapsed',
    grayscaleMask: false,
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

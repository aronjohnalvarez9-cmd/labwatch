let sessionId;

window.hcc.onRemoteIndicatorUpdate((session) => {
  sessionId = session.sessionId;
  document.getElementById('indicator-description').textContent =
    `Your screen is visible to ${session.masterUsername || 'the lab administrator'}.`;
});

document.getElementById('stop-sharing').addEventListener('click', async (event) => {
  if (!sessionId) return;
  const button = event.currentTarget;
  button.disabled = true;
  try {
    await window.hcc.stopLocalRemoteSession(sessionId);
  } catch (error) {
    document.getElementById('indicator-description').textContent =
      `Could not end the session: ${error.message}`;
    button.disabled = false;
  }
});

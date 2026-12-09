export default eventHandler(async (event) => {
  try {
    await getApsAccessToken(event)
    return { authenticated: true }
  } catch (err) {
    // Only a missing or rejected session means signed out; a failed refresh
    // (Autodesk unreachable, 5xx) keeps the session and answers 503
    if ((err as { statusCode?: number }).statusCode === 401) return { authenticated: false }
    throw err
  }
})

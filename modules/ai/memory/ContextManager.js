class ContextManager {
  constructor() {
    // In-memory mock for now
    this.sessions = {};
  }
  
  _sessionKey(userId, sessionId) {
    return `${String(userId || 'anonymous')}_${String(sessionId || 'default')}`;
  }

  getSession(userId, sessionId) {
    const key = this._sessionKey(userId, sessionId);
    if (!this.sessions[key]) {
      this.sessions[key] = {
        userId,
        sessionId: sessionId || 'default',
        history: [],
        lastIntent: null
      };
    }
    this.sessions[key].userId = userId;
    return this.sessions[key];
  }
  
  updateSession(sessionId, message, intent, userId = null) {
    const key = userId ? this._sessionKey(userId, sessionId) : Object.keys(this.sessions).find((k) => k.endsWith(`_${String(sessionId || 'default')}`));
    if (key && this.sessions[key]) {
      this.sessions[key].history.push(message);
      if (this.sessions[key].history.length > 10) {
        this.sessions[key].history.shift();
      }
      this.sessions[key].lastIntent = intent;
    }
  }

  clearConversation() {
    this.sessions = {};
  }
}

module.exports = new ContextManager();

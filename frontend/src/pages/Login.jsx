import { useState } from 'react';
import { api, saveStoredToken } from '../api';

export default function Login({ onLoginSuccess }) {
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [rememberMe, setRememberMe] = useState(true);
  const [error, setError] = useState('');
  const [info, setInfo] = useState('');
  const [busy, setBusy] = useState(false);

  async function handleSubmit(e) {
    e.preventDefault();
    setError('');
    setInfo('');

    if (!identifier.trim()) {
      setError('Please enter your Email or Employee ID.');
      return;
    }
    if (!password) {
      setError('Please enter your password.');
      return;
    }

    setBusy(true);
    try {
      const res = await api.post('/auth/login', {
        identifier: identifier.trim(),
        password,
        rememberMe,
      });
      saveStoredToken(res.token, rememberMe);
      onLoginSuccess(res.user);
    } catch (err) {
      setError(err.message || 'Login failed');
    } finally {
      setBusy(false);
    }
  }

  async function handleForgotPassword() {
    setError('');
    setInfo('');
    if (!identifier.trim()) {
      setError('Enter your Email or Employee ID above before requesting a reset.');
      return;
    }
    try {
      const res = await api.post('/auth/forgot-password', {
        identifier: identifier.trim(),
      });
      setInfo(res.message);
    } catch (err) {
      setError(err.message);
    }
  }

  function fillDemo(demoId, demoPass) {
    setIdentifier(demoId);
    setPassword(demoPass);
    setError('');
    setInfo('');
  }

  return (
    <div className="login-page">
      <div className="login-container">
        <div className="login-hero-side">
          <div className="login-brand-row">
            <span className="login-brand-dot" />
            <span className="login-brand-text">industrix</span>
          </div>
          <h1 className="login-hero-title">
            Real-Time Industry Operations Management System
          </h1>
          <p className="login-hero-sub">
            Unified command center for Smart Stock Guardian predictive inventory,
            supply chain deliveries, CRM pipelines, and external face biometric terminal attendance.
          </p>

          <div className="login-feature-list">
            <div className="login-feature-item">
              <span className="login-feature-badge">01</span>
              <div>
                <strong>Role-Based Operations Control</strong>
                <p>Dedicated Management & Employee dashboards with protected APIs.</p>
              </div>
            </div>
            <div className="login-feature-item">
              <span className="login-feature-badge">02</span>
              <div>
                <strong>External Biometric Terminal Sync</strong>
                <p>Hardware webhook, machine API, CSV fallback, and automated in/out pairing.</p>
              </div>
            </div>
            <div className="login-feature-item">
              <span className="login-feature-badge">03</span>
              <div>
                <strong>Monthly Analytics & Audit Trail</strong>
                <p>Working-day calendars, holiday exclusions, CSV export, and correction logs.</p>
              </div>
            </div>
          </div>

          <div className="login-proto-note">
            Hackathon Prototype Auth · Salted scrypt password hashing + signed tokens
          </div>
        </div>

        <div className="login-card-side">
          <div className="login-card">
            <div className="login-card-header">
              <h2>Sign in to Industrix</h2>
              <p>Access your operations workspace</p>
            </div>

            {error && (
              <div className="login-alert login-alert-error" role="alert">
                {error}
              </div>
            )}
            {info && (
              <div className="login-alert login-alert-info" role="status">
                {info}
              </div>
            )}

            <form onSubmit={handleSubmit} className="login-form" noValidate>
              <label className="login-field">
                <span>Email / Employee ID</span>
                <input
                  type="text"
                  className="login-input"
                  placeholder="admin@industrix.io or EMP-002"
                  value={identifier}
                  onChange={(e) => setIdentifier(e.target.value)}
                  autoComplete="username"
                />
              </label>

              <label className="login-field">
                <span>Password</span>
                <div className="password-wrap">
                  <input
                    type={showPassword ? 'text' : 'password'}
                    className="login-input"
                    placeholder="Enter your password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    autoComplete="current-password"
                  />
                  <button
                    type="button"
                    className="password-toggle"
                    onClick={() => setShowPassword((prev) => !prev)}
                  >
                    {showPassword ? 'Hide' : 'Show'}
                  </button>
                </div>
              </label>

              <div className="login-options-row">
                <label className="remember-check">
                  <input
                    type="checkbox"
                    checked={rememberMe}
                    onChange={(e) => setRememberMe(e.target.checked)}
                  />
                  <span>Remember me</span>
                </label>
                <button
                  type="button"
                  className="forgot-link"
                  onClick={handleForgotPassword}
                >
                  Forgot password?
                </button>
              </div>

              <button
                type="submit"
                className="login-submit-btn"
                disabled={busy}
              >
                {busy ? 'Signing in...' : 'Login'}
              </button>
            </form>

            <div className="demo-accounts-box">
              <div className="demo-title">Demo Prototype Accounts (click to fill)</div>
              <div className="demo-grid">
                <button
                  type="button"
                  className="demo-pill"
                  onClick={() => fillDemo('admin@industrix.io', 'Admin@123')}
                >
                  <strong>Admin / Manager</strong>
                  <span>admin@industrix.io · ADM-001</span>
                  <code>Admin@123</code>
                </button>
                <button
                  type="button"
                  className="demo-pill"
                  onClick={() => fillDemo('priya@industrix.io', 'Employee@123')}
                >
                  <strong>Employee (Priya)</strong>
                  <span>priya@industrix.io · EMP-002</span>
                  <code>Employee@123</code>
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

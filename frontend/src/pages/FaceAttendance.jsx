import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api';
import { usePolling } from '../hooks/usePolling';
import { extractFaceDescriptor, loadFaceModels } from '../utils/faceRecognition';

export default function FaceAttendance({ user, onNotify }) {
  const isAdmin = user?.role === 'admin';
  const [mode, setMode] = useState('attendance'); // 'attendance' | 'register'
  const [modelsReady, setModelsReady] = useState(false);
  const [modelsError, setModelsError] = useState('');

  const [cameraState, setCameraState] = useState('idle'); // 'idle' | 'starting' | 'active' | 'denied' | 'error'
  const [cameraError, setCameraError] = useState('');
  const videoRef = useRef(null);
  const streamRef = useRef(null);
  const canvasRef = useRef(null);

  const [capturedPreview, setCapturedPreview] = useState('');
  const [capturedDescriptor, setCapturedDescriptor] = useState(null);
  const [capturedScore, setCapturedScore] = useState(null);
  const [selectedEmployeeId, setSelectedEmployeeId] = useState('');
  const [manualEmployeeId, setManualEmployeeId] = useState('');
  const [manualDate, setManualDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [lastResult, setLastResult] = useState(null);
  const [busy, setBusy] = useState(false);

  const loadEmployees = useCallback(() => api.get('/employees'), []);
  const { data: employeesData, reload: reloadEmployees } = usePolling(loadEmployees, 5000);
  const employees = useMemo(() => employeesData || [], [employeesData]);

  const activeRegEmployeeId =
    selectedEmployeeId || (employees[0]?.id ? String(employees[0].id) : '');
  const activeManualEmployeeId =
    manualEmployeeId || (employees[0]?.id ? String(employees[0].id) : '');

  useEffect(() => {
    let active = true;
    loadFaceModels()
      .then(() => {
        if (active) setModelsReady(true);
      })
      .catch((err) => {
        if (active) setModelsError(err.message);
      });
    return () => {
      active = false;
    };
  }, []);

  const stopCamera = useCallback(() => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
  }, []);

  const startCamera = useCallback(async () => {
    stopCamera();
    if (!navigator.mediaDevices?.getUserMedia) {
      setCameraState('error');
      setCameraError(
        'Camera API unavailable in this browser context. Use Admin Manual Fallback if needed.'
      );
      return;
    }
    setCameraState('starting');
    setCameraError('');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } },
        audio: false,
      });
      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
      }
      setCameraState('active');
    } catch (err) {
      const denied =
        err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError';
      setCameraState(denied ? 'denied' : 'error');
      setCameraError(
        denied
          ? 'Camera permission denied. Allow webcam access in your browser settings and click Retry Camera.'
          : err.name === 'NotFoundError'
            ? 'No webcam device detected on this machine.'
            : `Unable to access camera: ${err.message}`
      );
    }
  }, [stopCamera]);

  useEffect(() => {
    const t = setTimeout(() => {
      startCamera();
    }, 0);
    return () => {
      clearTimeout(t);
      stopCamera();
    };
  }, [startCamera, stopCamera]);

  function captureVideoFrame() {
    const video = videoRef.current;
    const canvas = canvasRef.current;
    if (!video || !canvas || video.readyState < 2) {
      throw new Error('Camera feed is not ready yet.');
    }
    canvas.width = video.videoWidth || 640;
    canvas.height = video.videoHeight || 480;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    return canvas;
  }

  async function handleCaptureForRegistration() {
    setBusy(true);
    setLastResult(null);
    try {
      const canvas = captureVideoFrame();
      const { descriptor, score } = await extractFaceDescriptor(canvas);
      setCapturedPreview(canvas.toDataURL('image/jpeg', 0.85));
      setCapturedDescriptor(descriptor);
      setCapturedScore(score);
      onNotify('success', `Face detected (detection score ${score}). Ready to save.`);
    } catch (err) {
      onNotify('error', err.message);
    } finally {
      setBusy(false);
    }
  }

  function handleRetake() {
    setCapturedPreview('');
    setCapturedDescriptor(null);
    setCapturedScore(null);
  }

  async function handleSaveRegistration() {
    if (!activeRegEmployeeId || !capturedDescriptor) return;
    setBusy(true);
    try {
      const res = await api.post('/face/register', {
        employee_id: Number(activeRegEmployeeId),
        descriptor: capturedDescriptor,
      });
      onNotify('success', res.message);
      handleRetake();
      await reloadEmployees();
    } catch (err) {
      onNotify('error', err.message);
    } finally {
      setBusy(false);
    }
  }

  async function handleFaceAttendance(actionType) {
    setBusy(true);
    setLastResult(null);
    try {
      const canvas = captureVideoFrame();
      const { descriptor, score } = await extractFaceDescriptor(canvas);

      const endpoint =
        actionType === 'in' ? '/attendance/check-in' : '/attendance/check-out';
      const res = await api.post(endpoint, {
        method: 'face',
        descriptor,
      });

      setLastResult({
        ok: true,
        type: actionType,
        message: res.message,
        employee: res.employee,
        attendance: res.attendance,
        confidence: res.confidence,
        detectionScore: score,
      });
      onNotify('success', res.message);
      await reloadEmployees();
    } catch (err) {
      setLastResult({
        ok: false,
        type: actionType,
        message: err.message,
        confidence: err.data?.confidence,
        threshold: err.data?.threshold,
      });
      onNotify('error', err.message);
    } finally {
      setBusy(false);
    }
  }

  async function handleManualFallback(actionType) {
    if (!activeManualEmployeeId) return;
    setBusy(true);
    try {
      const endpoint =
        actionType === 'in' ? '/attendance/check-in' : '/attendance/check-out';
      const res = await api.post(endpoint, {
        method: 'manual',
        employee_id: Number(activeManualEmployeeId),
        date: manualDate,
      });
      onNotify('success', `${res.message} (Admin fallback)`);
      await reloadEmployees();
    } catch (err) {
      onNotify('error', err.message);
    } finally {
      setBusy(false);
    }
  }

  const selectedRegEmp = employees.find(
    (e) => String(e.id) === String(activeRegEmployeeId)
  );

  return (
    <div className="page-stack">
      <div className="panel-header wrap">
        <div>
          <h2>Biometric Face Recognition Attendance</h2>
          <p className="muted">
            Local neural face descriptor extraction (TinyFaceDetector + 68-Landmarks + ResNet 128-D)
          </p>
        </div>
        <div className="pill-tabs">
          <button
            className={`pill-tab ${mode === 'attendance' ? 'active' : ''}`}
            onClick={() => {
              setMode('attendance');
              handleRetake();
            }}
          >
            Check-In / Check-Out
          </button>
          {isAdmin && (
            <button
              className={`pill-tab ${mode === 'register' ? 'active' : ''}`}
              onClick={() => {
                setMode('register');
                setLastResult(null);
              }}
            >
              Face Registration (Admin)
            </button>
          )}
        </div>
      </div>

      {modelsError && (
        <div className="toast toast-error" style={{ margin: 0 }}>
          <span>{modelsError}</span>
        </div>
      )}

      <div className="two-col-grid">
        <section className="panel">
          <div className="panel-header wrap">
            <div>
              <h2>Live Camera Terminal</h2>
              <p className="muted">
                {modelsReady
                  ? 'Face recognition models loaded locally'
                  : 'Loading local face recognition models...'}
              </p>
            </div>
            <button className="btn btn-sm btn-secondary" onClick={startCamera}>
              Retry Camera
            </button>
          </div>

          <div className="camera-stage">
            {capturedPreview && mode === 'register' ? (
              <img
                src={capturedPreview}
                alt="Captured face frame"
                className="camera-video"
              />
            ) : (
              <video
                ref={videoRef}
                autoPlay
                muted
                playsInline
                className="camera-video"
              />
            )}

            {cameraState !== 'active' && (
              <div className="camera-overlay">
                <p className="cell-strong">
                  {cameraState === 'starting'
                    ? 'Requesting webcam permission...'
                    : cameraState === 'denied'
                      ? 'Camera Permission Denied'
                      : 'Camera Unavailable'}
                </p>
                {cameraError && <p className="muted">{cameraError}</p>}
              </div>
            )}
          </div>
          <canvas ref={canvasRef} style={{ display: 'none' }} />

          {mode === 'attendance' ? (
            <div className="btn-group">
              <button
                className="btn btn-in"
                disabled={busy || cameraState !== 'active' || !modelsReady}
                onClick={() => handleFaceAttendance('in')}
              >
                {busy ? 'Recognizing...' : 'Face Check-In'}
              </button>
              <button
                className="btn btn-out"
                disabled={busy || cameraState !== 'active' || !modelsReady}
                onClick={() => handleFaceAttendance('out')}
              >
                {busy ? 'Recognizing...' : 'Face Check-Out'}
              </button>
            </div>
          ) : (
            <div className="form-stack">
              <label>
                Select Employee to Register
                <select
                  className="input"
                  value={activeRegEmployeeId}
                  onChange={(e) => {
                    setSelectedEmployeeId(e.target.value);
                    handleRetake();
                  }}
                >
                  {employees.map((emp) => (
                    <option key={emp.id} value={emp.id}>
                      {emp.employee_code} — {emp.name} (
                      {emp.face_registered ? 'Registered' : 'Not Registered'})
                    </option>
                  ))}
                </select>
              </label>

              {selectedRegEmp && (
                <div className="muted">
                  Status:{' '}
                  <span
                    className={`badge ${
                      selectedRegEmp.face_registered ? 'badge-ok' : 'badge-warning'
                    }`}
                  >
                    {selectedRegEmp.face_registered
                      ? `Registered (${selectedRegEmp.face_registered_at || 'Saved'})`
                      : 'Not Registered'}
                  </span>
                </div>
              )}

              <div className="btn-group">
                {!capturedDescriptor ? (
                  <button
                    className="btn btn-primary"
                    disabled={
                      busy ||
                      cameraState !== 'active' ||
                      !modelsReady ||
                      !activeRegEmployeeId
                    }
                    onClick={handleCaptureForRegistration}
                  >
                    {busy ? 'Detecting face...' : 'Capture Face'}
                  </button>
                ) : (
                  <>
                    <button
                      className="btn btn-secondary"
                      disabled={busy}
                      onClick={handleRetake}
                    >
                      Retake
                    </button>
                    <button
                      className="btn btn-primary"
                      disabled={busy}
                      onClick={handleSaveRegistration}
                    >
                      {busy
                        ? 'Saving...'
                        : `Save Face Template (Score ${capturedScore})`}
                    </button>
                  </>
                )}
              </div>
            </div>
          )}

          {lastResult && (
            <div
              className={`face-result-box ${
                lastResult.ok ? 'result-ok' : 'result-fail'
              }`}
            >
              <strong>{lastResult.ok ? 'Verified' : 'Verification Failed'}</strong>
              <p>{lastResult.message}</p>
              {lastResult.attendance && (
                <div className="mono small-muted">
                  Status: {lastResult.attendance.status} · In:{' '}
                  {lastResult.attendance.check_in || '—'} · Out:{' '}
                  {lastResult.attendance.check_out || '—'} · Match Confidence:{' '}
                  {Math.round((lastResult.confidence || 0) * 100)}%
                </div>
              )}
            </div>
          )}
        </section>

        <div className="page-stack">
          <section className="panel">
            <div className="panel-header">
              <div>
                <h2>Today’s Attendance Status</h2>
                <p className="muted">
                  {isAdmin
                    ? 'All employees check-in, check-out & face registration status'
                    : 'Your personal check-in & check-out status today'}
                </p>
              </div>
            </div>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>ID</th>
                    <th>Employee</th>
                    <th>Face</th>
                    <th>Status</th>
                    <th>In / Out</th>
                    <th>Duration</th>
                  </tr>
                </thead>
                <tbody>
                  {employees.map((emp) => (
                    <tr key={emp.id}>
                      <td className="mono">{emp.employee_code}</td>
                      <td>
                        <div className="cell-strong">{emp.name}</div>
                        <div className="cell-sub">{emp.department || '—'}</div>
                      </td>
                      <td>
                        <span
                          className={`badge ${
                            emp.face_registered ? 'badge-ok' : 'badge-neutral'
                          }`}
                        >
                          {emp.face_registered ? 'Registered' : 'Pending'}
                        </span>
                      </td>
                      <td>
                        {emp.today_status ? (
                          <span
                            className={`badge ${
                              emp.today_status === 'Present'
                                ? 'badge-ok'
                                : emp.today_status === 'Late'
                                  ? 'badge-warning'
                                  : 'badge-danger'
                            }`}
                          >
                            {emp.today_status}
                          </span>
                        ) : (
                          <span className="muted">Not Marked</span>
                        )}
                      </td>
                      <td className="mono">
                        {emp.today_check_in || '—'} / {emp.today_check_out || '—'}
                      </td>
                      <td className="mono">
                        {emp.today_working_minutes
                          ? `${emp.today_working_minutes}m`
                          : '—'}
                      </td>
                    </tr>
                  ))}
                  {employees.length === 0 && (
                    <tr>
                      <td colSpan={6} className="state-box">
                        No employees found.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </section>

          {isAdmin && (
            <section className="panel">
              <div className="panel-header">
                <div>
                  <h2>Admin Manual Fallback</h2>
                  <p className="muted">
                    Use when a camera is unavailable or biometric verification cannot run
                  </p>
                </div>
              </div>
              <div className="inline-form-grid">
                <select
                  className="input"
                  value={activeManualEmployeeId}
                  onChange={(e) => setManualEmployeeId(e.target.value)}
                >
                  {employees.map((emp) => (
                    <option key={emp.id} value={emp.id}>
                      {emp.employee_code} — {emp.name}
                    </option>
                  ))}
                </select>
                <input
                  type="date"
                  className="input"
                  value={manualDate}
                  onChange={(e) => setManualDate(e.target.value)}
                />
                <button
                  className="btn btn-in"
                  disabled={busy || !activeManualEmployeeId}
                  onClick={() => handleManualFallback('in')}
                >
                  Manual Check-In
                </button>
                <button
                  className="btn btn-out"
                  disabled={busy || !activeManualEmployeeId}
                  onClick={() => handleManualFallback('out')}
                >
                  Manual Check-Out
                </button>
              </div>
            </section>
          )}
        </div>
      </div>
    </div>
  );
}

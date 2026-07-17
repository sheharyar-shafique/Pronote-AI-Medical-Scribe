import { useEffect, useCallback, useRef } from 'react';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { Toaster, toast } from 'react-hot-toast';
import { useAuthStore, useRecordingStore } from './store';
import { authApi, templatesApi, ApiError } from './services/api';
import {
  LandingPage,
  LoginPage,
  SignupPage,
  ForgotPasswordPage,
  DashboardPage,
  CapturePage,
  DictationPage,
  TextToNotePage,
  UploadPage,
  NotesPage,
  NoteEditorPage,
  PatientPage,
  PatientsListPage,
  TemplatesPage,
  TemplateEditorPage,
  HelpCenterPage,
  DemoSessionPage,
  SettingsPage,
  AdminPage,
  TeamPage,
  AnalyticsPage,
  HipaaBaaPage,
  SubscriptionLockedPage,
  TermsPage,
  PrivacyPage,
  DeleteAccountPage,
  EnterprisePage,
} from './pages';

// HIPAA: Session inactivity timeout (30 minutes)
const SESSION_TIMEOUT_MS = 30 * 60 * 1000;

// Protected Route component with subscription check
function ProtectedRoute({ children }: { children: React.ReactNode }) {
  const { isAuthenticated, user } = useAuthStore();
  
  if (!isAuthenticated) {
    return <Navigate to="/login" replace />;
  }
  
  // Check if subscription is inactive (locked account)
  if (user?.subscriptionStatus === 'inactive') {
    return <Navigate to="/subscription-locked" replace />;
  }
  
  return <>{children}</>;
}

// Locked Route - only accessible when subscription is inactive
function LockedRoute({ children }: { children: React.ReactNode }) {
  const { isAuthenticated, user } = useAuthStore();
  
  if (!isAuthenticated) {
    return <Navigate to="/login" replace />;
  }
  
  // If subscription is active, redirect to dashboard
  if (user?.subscriptionStatus !== 'inactive') {
    return <Navigate to="/dashboard" replace />;
  }
  
  return <>{children}</>;
}

// Admin Route component
function AdminRoute({ children }: { children: React.ReactNode }) {
  const { isAuthenticated, user } = useAuthStore();
  
  if (!isAuthenticated) {
    return <Navigate to="/login" replace />;
  }
  
  if (user?.role !== 'admin') {
    return <Navigate to="/dashboard" replace />;
  }
  
  return <>{children}</>;
}

function App() {
  const { checkAuth, logout, isAuthenticated } = useAuthStore();
  const timeoutRef = useRef<NodeJS.Timeout | null>(null);

  useEffect(() => {
    checkAuth();
  }, [checkAuth]);

  // Warm the custom-templates cache as soon as the user is authenticated —
  // regardless of which page they land on. Several pages (dashboard/notes
  // lists, note editor) resolve custom template names/sections from the
  // localStorage cache, which previously was only written when the user
  // happened to visit the Capture or Templates pages. On a fresh browser that
  // meant custom-template notes showed "Custom Template" labels and could
  // render with the wrong (empty) section layout until Capture was opened.
  useEffect(() => {
    if (!isAuthenticated) return;
    templatesApi.getPreferences().then(res => {
      if (res.preferences?.customTemplates) {
        try {
          localStorage.setItem(
            'pronote_custom_templates',
            JSON.stringify(res.preferences.customTemplates)
          );
        } catch {}
      }
    }).catch(() => {
      // Offline — per-page fallbacks (server fetch in the editor, content-
      // derived sections) still apply.
    });
  }, [isAuthenticated]);

  // HIPAA: Auto-logout on inactivity
  const resetTimer = useCallback(function arm() {
    if (timeoutRef.current) clearTimeout(timeoutRef.current);
    if (!isAuthenticated) return;

    timeoutRef.current = setTimeout(() => {
      // An in-progress visit recording counts as activity even with no mouse or
      // keyboard input — the clinician is talking to the patient, not the screen.
      // Logging out here would abort the recorder and lose the entire visit
      // (assessments legitimately run 30+ minutes hands-free). Re-arm and check
      // again instead.
      const recordingStatus = useRecordingStore.getState().session.status;
      if (
        recordingStatus === 'recording' ||
        recordingStatus === 'paused' ||
        recordingStatus === 'processing'
      ) {
        arm();
        return;
      }
      logout();
      toast.error('Session expired due to inactivity. Please log in again.', { duration: 5000 });
    }, SESSION_TIMEOUT_MS);
  }, [isAuthenticated, logout]);

  useEffect(() => {
    if (!isAuthenticated) return;

    // 'pronote:activity' is a synthetic event dispatched by hands-free flows
    // (e.g. dictation) so ongoing speech counts as activity without requiring
    // mouse/keyboard input.
    const events = ['mousedown', 'keydown', 'touchstart', 'scroll', 'mousemove', 'pronote:activity'];
    events.forEach(e => window.addEventListener(e, resetTimer, { passive: true }));
    resetTimer(); // start the timer

    return () => {
      events.forEach(e => window.removeEventListener(e, resetTimer));
      if (timeoutRef.current) clearTimeout(timeoutRef.current);
    };
  }, [isAuthenticated, resetTimer]);

  // HIPAA: Proactive token refresh (refresh at 23h to avoid expiry mid-session)
  useEffect(() => {
    if (!isAuthenticated) return;
    const refreshInterval = setInterval(async () => {
      try {
        const resp = await authApi.refresh();
        if (resp?.token) {
          useAuthStore.setState({ token: resp.token });
        }
      } catch (error) {
        // Only force logout when the server explicitly rejected the token.
        // A transient network/5xx failure here shouldn't end the session —
        // the token is still valid for ~1 more hour and the next interval
        // (or a page reload) can retry.
        const status = error instanceof ApiError ? error.status : 0;
        if (status === 401 || status === 403) {
          logout();
          toast.error('Session expired. Please log in again.', { duration: 5000 });
        }
      }
    }, 23 * 60 * 60 * 1000); // 23 hours

    return () => clearInterval(refreshInterval);
  }, [isAuthenticated, logout]);

  return (
    <BrowserRouter>
      <Toaster
        position="top-right"
        toastOptions={{
          duration: 3000,
          style: {
            background: '#fff',
            color: '#333',
            borderRadius: '12px',
            boxShadow: '0 4px 12px rgba(0, 0, 0, 0.1)',
          },
          success: {
            iconTheme: {
              primary: '#10B981',
              secondary: '#fff',
            },
          },
          error: {
            iconTheme: {
              primary: '#EF4444',
              secondary: '#fff',
            },
          },
        }}
      />
      <Routes>
        {/* Public Routes */}
        <Route path="/" element={<LandingPage />} />
        <Route path="/login" element={<LoginPage />} />
        <Route path="/signup" element={<SignupPage />} />
        <Route path="/forgot-password" element={<ForgotPasswordPage />} />
        <Route path="/terms" element={<TermsPage />} />
        <Route path="/privacy" element={<PrivacyPage />} />
        <Route path="/delete-account" element={<DeleteAccountPage />} />
        
        {/* Subscription Locked Route */}
        <Route
          path="/subscription-locked"
          element={
            <LockedRoute>
              <SubscriptionLockedPage />
            </LockedRoute>
          }
        />
        
        {/* Protected Routes */}
        <Route
          path="/dashboard"
          element={
            <ProtectedRoute>
              <DashboardPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/capture"
          element={
            <ProtectedRoute>
              <CapturePage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/dictation"
          element={
            <ProtectedRoute>
              <DictationPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/text-to-note"
          element={
            <ProtectedRoute>
              <TextToNotePage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/upload"
          element={
            <ProtectedRoute>
              <UploadPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/notes"
          element={
            <ProtectedRoute>
              <NotesPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/notes/:id"
          element={
            <ProtectedRoute>
              <NoteEditorPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/patients"
          element={
            <ProtectedRoute>
              <PatientsListPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/patients/:patientName"
          element={
            <ProtectedRoute>
              <PatientPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/templates"
          element={
            <ProtectedRoute>
              <TemplatesPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/templates/new"
          element={
            <ProtectedRoute>
              <TemplateEditorPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/templates/:id/edit"
          element={
            <ProtectedRoute>
              <TemplateEditorPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/help"
          element={
            <ProtectedRoute>
              <HelpCenterPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/demo"
          element={
            <ProtectedRoute>
              <DemoSessionPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/settings"
          element={
            <ProtectedRoute>
              <SettingsPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/team"
          element={
            <ProtectedRoute>
              <TeamPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/analytics"
          element={
            <ProtectedRoute>
              <AnalyticsPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/hipaa-baa"
          element={
            <ProtectedRoute>
              <HipaaBaaPage />
            </ProtectedRoute>
          }
        />
        <Route
          path="/enterprise"
          element={
            <ProtectedRoute>
              <EnterprisePage />
            </ProtectedRoute>
          }
        />
        
        {/* Admin Routes */}
        <Route
          path="/admin"
          element={
            <AdminRoute>
              <AdminPage />
            </AdminRoute>
          }
        />
        
        {/* Catch all - redirect to landing */}
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </BrowserRouter>
  );
}

export default App;

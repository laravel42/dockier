import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { authApi } from "../services/api";
import { ApiError } from "../services/api-error";
import { useAuth } from "../context/AuthContext";
import { usePermissions } from "../context/PermissionsContext";
import Alert from "../components/ui/Alert";
import AuthLayout from "../components/AuthLayout";
import { InputWithLabel } from "../components/ui/fields";
import { btnLink } from "../utils/styles";
import Button from "../components/ui/Button";
import { getErrorMessage } from "../utils/errors";

export default function Login() {
  const [email, setEmail] = useState("");
  const [otpToken, setOtpToken] = useState("");
  const [otpSent, setOtpSent] = useState(false);
  // Set once the email code is accepted for an account with 2FA.
  const [challengeToken, setChallengeToken] = useState("");
  const [twoFactorCode, setTwoFactorCode] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [cooldownSeconds, setCooldownSeconds] = useState(0);
  const { login, logout } = useAuth();
  const { refresh: refreshPermissions } = usePermissions();
  const navigate = useNavigate();

  useEffect(() => {
    if (cooldownSeconds <= 0) return;
    const timer = window.setInterval(() => {
      setCooldownSeconds((value) => Math.max(0, value - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [cooldownSeconds]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    setNotice("");
    setLoading(true);
    try {
      if (challengeToken) {
        const res = await authApi.verify2FA({ challengeToken, code: twoFactorCode });
        login(res.session.token, res.session.userId);
        await refreshPermissions();
        navigate("/projects");
      } else if (!otpSent) {
        if (cooldownSeconds > 0) {
          throw new Error(`Please wait ${cooldownSeconds}s before requesting another code.`);
        }
        // Neon Auth sends the code, so this app no longer needs a mail provider
        // for sign-in. It answers the same for an address with no account.
        const { sendEmailCode } = await import("../services/neon-auth");
        await sendEmailCode(email);
        setOtpSent(true);
        setNotice("If that email has an account, a sign-in code is on its way.");
        setCooldownSeconds(60);
      } else {
        // The code proves the address; the exchange turns Neon's 15-minute token
        // into this app's tenant token and drops it. A 2FA account gets a
        // challenge back instead of a session.
        const { signInWithEmailCode } = await import("../services/neon-auth");
        const token = await signInWithEmailCode(email, otpToken);
        const res = await authApi.exchangeNeonToken({ token });
        if ("twoFactorRequired" in res) {
          setChallengeToken(res.challengeToken);
          return;
        }
        login(res.session.token, res.session.userId);
        await refreshPermissions();
        navigate("/projects");
      }
    } catch (err) {
      if (err instanceof ApiError && err.isRateLimit) {
        setCooldownSeconds((value) => (value > 0 ? value : 60));
      }
      setError(getErrorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  const resetFlow = () => {
    setOtpSent(false);
    setOtpToken("");
    setChallengeToken("");
    setTwoFactorCode("");
    setError("");
    setNotice("");
  };

  const demoLoginEnabled =
    import.meta.env.DEV || import.meta.env.VITE_ENABLE_DEMO_LOGIN === "true";

  const handleDemoLogin = async () => {
    setError("");
    setNotice("");
    setLoading(true);
    try {
      const res = await authApi.demoLogin();
      login(res.session.token, res.session.userId);
      try {
        await authApi.getMe();
      } catch {
        logout();
        throw new Error("Demo workspace setup failed. Try again or sign up for a full account.");
      }
      await refreshPermissions();
      navigate("/projects");
    } catch (err) {
      setError(getErrorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  return (
    <AuthLayout>
      <h1 className="font-display font-semibold text-foreground">Welcome back</h1>
      <p className="mt-1 mb-6 text-sm text-muted-foreground">
        {challengeToken
          ? "Enter the code from your authenticator app, or a recovery code"
          : otpSent
            ? "Enter the code sent to your email"
            : "Sign in with a secure email code"}
      </p>

      {error && <Alert variant="error" className="mb-4">{error}</Alert>}
      {notice && <Alert variant="info" className="mb-4">{notice}</Alert>}

      <form onSubmit={handleSubmit} className="space-y-5">
        <InputWithLabel
          id="email"
          name="email"
          label="Email"
          type="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          required
          disabled={otpSent}
          // `username`, not `email`: that is the value password managers in
          // modern browsers recognise for the identifier of a sign-in form, and
          // without it they will not offer the saved credential at all.
          autoComplete="username"
          // An address is an identifier, not prose. Left to itself the browser
          // will happily "correct" it into one the account does not match.
          spellCheck={false}
        />
        {challengeToken && (
          <InputWithLabel
            id="two-factor-code"
            label="Authentication code"
            type="text"
            value={twoFactorCode}
            onChange={(e) => setTwoFactorCode(e.target.value)}
            placeholder="123456 or ABCDE-FGHIJ"
            minLength={6}
            required
            autoFocus
            autoComplete="one-time-code"
          />
        )}
        {otpSent && !challengeToken && (
          <InputWithLabel
            id="otp-token"
            label="Email code"
            type="text"
            value={otpToken}
            onChange={(e) => setOtpToken(e.target.value)}
            placeholder="Enter code"
            minLength={4}
            required
            autoComplete="one-time-code"
          />
        )}
        <Button
          type="submit"
          variant="primary"
          size="lg"
          className="w-full"
          disabled={loading || (!otpSent && cooldownSeconds > 0)}
        >
          {loading
            ? "Please wait..."
            : otpSent
              ? "Verify and sign in"
              : cooldownSeconds > 0
                ? `Retry in ${cooldownSeconds}s`
                : "Send sign-in code"}
        </Button>
        {otpSent && (
          <Button variant="outline" size="lg" className="w-full" onClick={resetFlow}>
            Use a different email
          </Button>
        )}
      </form>

      {demoLoginEnabled && (
      <Button
        variant="outline"
        size="lg"
        className="w-full mt-3"
        onClick={handleDemoLogin}
        disabled={loading}
      >
        Continue in demo mode
      </Button>
      )}

      {!demoLoginEnabled && (
        <p className="mt-3 text-center text-xs text-muted-foreground">
          Demo mode is for local development. Use Sign up to create a production account.
        </p>
      )}

      <p className="mt-6 text-center text-sm text-muted-foreground">
        Need an account?{" "}
        <Link to="/register" className={btnLink}>
          Sign up
        </Link>
      </p>
    </AuthLayout>
  );
}

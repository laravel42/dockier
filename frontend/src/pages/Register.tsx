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

export default function Register() {
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [workspaceName, setWorkspaceName] = useState("");
  const [code, setCode] = useState("");
  const [codeSent, setCodeSent] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [loading, setLoading] = useState(false);
  const [cooldownSeconds, setCooldownSeconds] = useState(0);
  const { login } = useAuth();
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
      if (!codeSent) {
        if (cooldownSeconds > 0) {
          throw new Error(`Please wait ${cooldownSeconds}s before requesting another code.`);
        }
        const { sendEmailCode } = await import("../services/neon-auth");
        await sendEmailCode(email);
        setCodeSent(true);
        setNotice("Check your inbox for the code, then enter it below.");
        setCooldownSeconds(60);
        return;
      }

      // No password: verifying the code IS the sign-up. Neon Auth registers an
      // address it does not know yet, and `name` is only read on that first
      // registration — which is why it travels here rather than in the exchange.
      const { signInWithEmailCode } = await import("../services/neon-auth");
      const token = await signInWithEmailCode(email, code, name);

      const res = await authApi.exchangeNeonToken({
        token,
        tenantName: workspaceName.trim() || undefined,
      });
      if ("twoFactorRequired" in res) {
        throw new Error(
          "This account already exists and uses two-factor authentication. Sign in from the login page.",
        );
      }
      login(res.session.token, res.session.userId);
      await refreshPermissions();
      navigate("/projects");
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
    setCodeSent(false);
    setCode("");
    setError("");
    setNotice("");
  };

  return (
    <AuthLayout>
      <h1 className="font-display font-semibold text-foreground">Create account</h1>
      <p className="mt-1 mb-6 text-sm text-muted-foreground">
        {codeSent
          ? "Enter the code sent to your email to finish"
          : "We email you a code to confirm your address. No password to choose."}
      </p>

      {error && <Alert variant="error" className="mb-4">{error}</Alert>}
      {notice && <Alert variant="info" className="mb-4">{notice}</Alert>}

      <form onSubmit={handleSubmit} className="space-y-5">
        <InputWithLabel
          id="name"
          name="name"
          label="Name"
          type="text"
          autoComplete="name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          required
          minLength={2}
          disabled={codeSent}
        />
        <InputWithLabel
          id="email"
          name="email"
          label="Email"
          type="email"
          autoComplete="username"
          spellCheck={false}
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          required
          disabled={codeSent}
        />
        <InputWithLabel
          id="workspace-name"
          label="Workspace name"
          type="text"
          value={workspaceName}
          onChange={(e) => setWorkspaceName(e.target.value)}
          placeholder={`${name || "Your"} workspace`}
          optional
          disabled={codeSent}
        />
        {codeSent && (
          <InputWithLabel
            id="signup-code"
            label="Email code"
            type="text"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            placeholder="Enter code"
            minLength={4}
            required
            autoFocus
            autoComplete="one-time-code"
          />
        )}
        <Button
          type="submit"
          variant="primary"
          size="lg"
          className="w-full"
          disabled={loading || (!codeSent && cooldownSeconds > 0)}
        >
          {loading
            ? "Please wait..."
            : codeSent
              ? "Create account"
              : cooldownSeconds > 0
                ? `Retry in ${cooldownSeconds}s`
                : "Email me a code"}
        </Button>
        {codeSent && (
          <Button variant="outline" size="lg" className="w-full" onClick={resetFlow}>
            Change these details
          </Button>
        )}
      </form>
      <p className="mt-6 text-center text-sm text-muted-foreground">
        Already have an account?{" "}
        <Link to="/login" className={btnLink}>
          Sign in
        </Link>
      </p>
    </AuthLayout>
  );
}

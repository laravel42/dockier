import { CheckIcon, CopyIcon } from "lucide-react";
import { useCopyToClipboard } from "@/hooks/useCopyToClipboard";
import { AWS_IAM_POLICY } from "@/data/awsIamPolicy";
import Button from "@/components/ui/Button";
import { labelCls } from "@/utils/styles";

/**
 * The IAM policy, presented as another field of the credential form rather than
 * behind a disclosure: it is the step the user performs BEFORE the access key
 * exists, so hiding it hides the prerequisite. The well is a window, not the
 * document — the policy is 100 lines nobody reads, so what the surface owes the
 * user is the copy action, proof of what they are granting, and where it goes.
 */
export default function AwsIamPolicyHint() {
  const { copied, copy } = useCopyToClipboard();
  return (
    <div>
      <span className={`${labelCls} mb-1.5`}>Required IAM permissions</span>
      <p className="text-xs text-text-muted mb-2">
        Attach this policy to the IAM user whose keys you use here.
      </p>
      <div className="relative">
        {/* Focusable: a scroll container a keyboard user cannot reach is unreadable.
            pr-24 keeps the longest line from sliding under the copy button. */}
        <pre
          tabIndex={0}
          role="region"
          aria-label="AWS IAM policy JSON"
          /* 182px = 8 lines of 19.5px + 24px padding + 2px border, so the window
             ends on a line boundary instead of through a row of glyphs. */
          className="max-h-[182px] overflow-auto rounded-md border border-border bg-background p-3 pr-24 font-mono text-xs/relaxed text-text-secondary focus-visible:border-primary focus-visible:ring-3 focus-visible:ring-ring/50"
        >
          {AWS_IAM_POLICY}
        </pre>
        <Button type="button" variant="outline" size="sm" className="absolute right-2 top-2 z-10"
          onClick={() => void copy(AWS_IAM_POLICY)}
          iconLeft={copied !== null ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}>
          {copied !== null ? "Copied" : "Copy"}
        </Button>
        {/* Scrolling content paints over padding-bottom, which left the next line
            sliced at the edge. The fade is as tall as that padding, so it reads as
            "more below" while scrolling and clears the last line at the end.
            Inset by the border so the focus ring outside it stays whole. */}
        <div aria-hidden className="pointer-events-none absolute inset-x-px bottom-px h-3 rounded-b-md bg-linear-to-t from-background to-transparent" />
      </div>
    </div>
  );
}

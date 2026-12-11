"use client";

import { useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { WizardShell } from "@/components/wizard/WizardShell";
import { StepIdentity } from "@/components/wizard/StepIdentity";
import { StepTopicFilters } from "@/components/wizard/StepTopicFilters";
import { StepGroups } from "@/components/wizard/StepGroups";
import { StepTheme } from "@/components/wizard/StepTheme";
import { StepContentBrief } from "@/components/wizard/StepContentBrief";
import { StepPreview } from "@/components/wizard/StepPreview";
import { StepGoLive } from "@/components/wizard/StepGoLive";
import { StepGridFeed } from "@/components/wizard/StepGridFeed";
import { wizardStepsFor } from "@/components/wizard/wizard-steps";
import type { WizardFormData } from "@/types/dashboard";
import { defaultWizardForm } from "@/lib/wizard-defaults";

export default function WizardPage(): React.ReactElement {
  const router = useRouter();
  const searchParams = useSearchParams();
  const preselectedDomain = searchParams.get("domain") ?? "";

  const [formData, setFormData] = useState<WizardFormData>(() => ({
    ...defaultWizardForm(),
    domain: preselectedDomain || "",
  }));
  const [stagingResult, setStagingResult] = useState<{
    stagingUrl: string;
    siteFolder: string;
  } | null>(null);

  function updateForm(updates: Partial<WizardFormData>): void {
    // A staged site was built with the old template: switching templates
    // invalidates it, so Preview/Review don't restore a stale result.
    if (updates.template !== undefined && updates.template !== (formData.template ?? "modern")) {
      setStagingResult(null);
    }
    setFormData((prev) => ({ ...prev, ...updates }));
  }

  // The template can only change on "Create Site" (index 0 in both lists), so
  // the shell's current index always stays valid when the list switches.
  const steps = wizardStepsFor(formData.template);

  return (
    <WizardShell steps={steps}>
      {({ stepName, goNext, goBack }): React.ReactNode => {
        // Render by step name, not index, so the two lists can't drift.
        switch (stepName) {
          case "Create Site":
            return (
              <StepIdentity
                data={formData}
                onChange={updateForm}
                onNext={goNext}
                onCancel={(): void => router.push("/")}
              />
            );
          case "Content Brief":
            return (
              <StepContentBrief
                data={formData}
                onChange={updateForm}
                onNext={goNext}
                onBack={goBack}
              />
            );
          case "Topic Filters":
            return (
              <StepTopicFilters
                data={formData}
                onChange={updateForm}
                onNext={goNext}
                onBack={goBack}
              />
            );
          case "Grid Feed":
            return (
              <StepGridFeed
                data={formData}
                onChange={updateForm}
                onNext={goNext}
                onBack={goBack}
              />
            );
          case "Groups":
            return (
              <StepGroups
                data={formData}
                onChange={updateForm}
                onNext={goNext}
                onBack={goBack}
              />
            );
          case "Theme":
            return (
              <StepTheme
                data={formData}
                onChange={updateForm}
                onNext={goNext}
                onBack={goBack}
              />
            );
          case "Preview":
            return (
              <StepPreview
                data={formData}
                onNext={goNext}
                onBack={goBack}
                onStagingResult={setStagingResult}
                existingResult={stagingResult}
              />
            );
          case "Review":
            return (
              <StepGoLive
                data={formData}
                stagingResult={stagingResult}
                onBack={goBack}
              />
            );
          default:
            return null;
        }
      }}
    </WizardShell>
  );
}

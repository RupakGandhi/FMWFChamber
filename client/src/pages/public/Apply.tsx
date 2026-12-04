import { useState, useEffect, useRef } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Checkbox } from "@/components/ui/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { trpc } from "@/lib/trpc";
import { useParams, useLocation, useSearch } from "wouter";
import { ClipboardList, ArrowRight, ArrowLeft, Send, Loader2, Bookmark, Copy } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { toast } from "sonner";
import { FormField } from "../../../../drizzle/schema";
import { militaryContactFields, registrationContact, restoreContactAnswers } from "@/lib/militaryContact";
import RichInstructions from "@/components/RichInstructions";
import { allowedFileTypes, isUploadedFile, MAX_UPLOAD_MB, visibleFields, withoutHiddenAnswers } from "@shared/formLogic";

export default function PublicApply() {
  const { slug } = useParams<{ slug: string }>();
  const [, setLocation] = useLocation();
  
  const { data: program, isLoading, error } = trpc.programs.getBySlug.useQuery({ slug: slug || '' });
  
  const [currentStep, setCurrentStep] = useState(0);
  const [formData, setFormData] = useState<Record<string, unknown>>({});
  const [uploadingFields, setUploadingFields] = useState<string[]>([]);
  const [standardContact, setApplicantInfo] = useState({
    name: '',
    email: '',
    phone: '',
    organization: '',
  });

  const fields = program?.formConfig?.fields ?? [];
  const contactFields = militaryContactFields(program?.slug, fields, program?.settings?.requireOrganization);
  const applicantInfo = registrationContact(standardContact, contactFields, formData);
  // Saved drafts use the original page numbering, including the former first contact page.
  const draftStepOffset = contactFields ? 1 : 0;

  // Save and Return: the private token for this applicant's saved copy, if any.
  const resumeToken = new URLSearchParams(useSearch()).get('resume');
  const [draftToken, setDraftToken] = useState<string | null>(null);
  const [savedLink, setSavedLink] = useState<{ link: string; emailed: boolean } | null>(null);
  const openedDraft = useRef(false);

  const saveDraftMutation = trpc.applicationDrafts.save.useMutation({
    onSuccess: (result) => {
      setDraftToken(result.token);
      setSavedLink({ link: `${window.location.origin}/apply/${slug}?resume=${result.token}`, emailed: result.emailed });
    },
    onError: (error) => toast.error(error.message),
  });

  const openDraftMutation = trpc.applicationDrafts.open.useMutation({
    onSuccess: (draft) => {
      const contact = {
        name: draft.applicantName,
        email: draft.applicantEmail,
        phone: draft.applicantPhone,
        organization: draft.organizationName,
      };
      setApplicantInfo(contact);
      setFormData(restoreContactAnswers(contact, contactFields, draft.formData as Record<string, unknown>));
      setCurrentStep(Math.max(0, draft.currentStep - draftStepOffset));
      setDraftToken(resumeToken);
      toast.success('Welcome back. Your saved application is ready to finish.');
    },
    onError: (error) => toast.error(error.message),
  });

  useEffect(() => {
    if (!resumeToken || !program || openedDraft.current) return;
    openedDraft.current = true;
    openDraftMutation.mutate({ programSlug: slug || '', token: resumeToken });
    // Opens the saved application once, when the program has loaded.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resumeToken, program]);

  const submitMutation = trpc.applications.submit.useMutation({
    onSuccess: (data) => {
      toast.success('Application submitted successfully!');
      setLocation(`/confirmation/${data.applicationNumber}`);
    },
    onError: (error) => {
      toast.error(error.message);
    }
  });

  if (isLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <Loader2 className="h-8 w-8 animate-spin text-primary" />
      </div>
    );
  }

  if (error || !program) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <Card className="max-w-md">
          <CardHeader>
            <CardTitle>Program Not Found</CardTitle>
            <CardDescription>
              This application program is not currently available or does not exist.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Button onClick={() => setLocation('/')}>
              Return Home
            </Button>
          </CardContent>
        </Card>
      </div>
    );
  }

  const formConfig = program.formConfig || { fields: [] };
  
  // Group fields into steps (sections)
  const steps: { title: string; fields: FormField[] }[] = [];
  let currentSection = { title: 'Application Details', fields: [] as FormField[] };
  
  const contactStep = formConfig.contactStep ?? {};
  if (!contactFields) steps.push({ title: contactStep.title || 'Contact Information', fields: [] });
  
  visibleFields(fields, formData).forEach(field => {
    if (field.type === 'heading') {
      if (currentSection.fields.length > 0) {
        steps.push(currentSection);
      }
      currentSection = { title: field.label, fields: [] };
    } else {
      currentSection.fields.push(field);
    }
  });
  
  if (currentSection.fields.length > 0) {
    steps.push(currentSection);
  }

  // If no custom fields, just have contact info
  if (!contactFields && steps.length === 1) {
    steps.push({ title: 'Application Details', fields: [] });
  }

  // Changing an earlier answer can remove steps.
  if (currentStep > steps.length - 1) setCurrentStep(steps.length - 1);

  const uploadFile = async (field: FormField, file: File) => {
    if (file.size > MAX_UPLOAD_MB * 1024 * 1024) {
      toast.error(`Files must be ${MAX_UPLOAD_MB} MB or smaller.`);
      return;
    }
    setUploadingFields(prev => [...prev, field.id]);
    try {
      const query = new URLSearchParams({ slug: slug || '', fieldId: field.id, name: file.name });
      const response = await fetch(`/api/public/uploads?${query}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: file,
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error);
      handleFieldChange(field.id, result);
    } catch (uploadError) {
      toast.error(uploadError instanceof Error && uploadError.message ? uploadError.message : 'The file could not be uploaded.');
    } finally {
      setUploadingFields(prev => prev.filter(id => id !== field.id));
    }
  };

  const handleFieldChange = (fieldId: string, value: unknown) => {
    setFormData(prev => ({ ...prev, [fieldId]: value }));
  };

  const renderField = (field: FormField) => {
    const value = formData[field.id];

    switch (field.type) {
      case 'text':
      case 'email':
      case 'phone':
        return (
          <div key={field.id} className="space-y-2">
            <Label htmlFor={field.id}>
              {field.label}
              {field.required && <span className="text-destructive ml-1">*</span>}
            </Label>
            <Input
              id={field.id}
              type={field.type === 'email' ? 'email' : field.type === 'phone' ? 'tel' : 'text'}
              placeholder={field.placeholder}
              value={String(value || '')}
              onChange={(e) => handleFieldChange(field.id, e.target.value)}
              required={field.required}
            />
            {field.helpText && (
              <p className="text-sm text-muted-foreground">{field.helpText}</p>
            )}
          </div>
        );

      case 'textarea':
        return (
          <div key={field.id} className="space-y-2">
            <Label htmlFor={field.id}>
              {field.label}
              {field.required && <span className="text-destructive ml-1">*</span>}
            </Label>
            <Textarea
              id={field.id}
              placeholder={field.placeholder}
              value={String(value || '')}
              onChange={(e) => handleFieldChange(field.id, e.target.value)}
              required={field.required}
              rows={5}
            />
            {field.helpText && (
              <p className="text-sm text-muted-foreground">{field.helpText}</p>
            )}
          </div>
        );

      case 'number':
        return (
          <div key={field.id} className="space-y-2">
            <Label htmlFor={field.id}>
              {field.label}
              {field.required && <span className="text-destructive ml-1">*</span>}
            </Label>
            <Input
              id={field.id}
              type="number"
              placeholder={field.placeholder}
              value={String(value || '')}
              onChange={(e) => handleFieldChange(field.id, parseInt(e.target.value))}
              required={field.required}
            />
          </div>
        );

      case 'date':
        return (
          <div key={field.id} className="space-y-2">
            <Label htmlFor={field.id}>
              {field.label}
              {field.required && <span className="text-destructive ml-1">*</span>}
            </Label>
            <Input
              id={field.id}
              type="date"
              value={String(value || '')}
              onChange={(e) => handleFieldChange(field.id, e.target.value)}
              required={field.required}
            />
          </div>
        );

      case 'select':
        return (
          <div key={field.id} className="space-y-2">
            <Label htmlFor={field.id}>
              {field.label}
              {field.required && <span className="text-destructive ml-1">*</span>}
            </Label>
            <Select
              value={String(value || '')}
              onValueChange={(v) => handleFieldChange(field.id, v)}
            >
              <SelectTrigger>
                <SelectValue placeholder={field.placeholder || 'Select an option'} />
              </SelectTrigger>
              <SelectContent>
                {field.options?.map(opt => (
                  <SelectItem key={typeof opt === 'string' ? opt : opt.value} value={typeof opt === 'string' ? opt : opt.value}>
                    {typeof opt === 'string' ? opt : opt.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        );

      case 'radio':
        return (
          <div key={field.id} className="space-y-2">
            <Label>
              {field.label}
              {field.required && <span className="text-destructive ml-1">*</span>}
            </Label>
            <RadioGroup
              value={String(value || '')}
              onValueChange={(v) => handleFieldChange(field.id, v)}
            >
              {field.options?.map(opt => {
                const optValue = typeof opt === 'string' ? opt : opt.value;
                const optLabel = typeof opt === 'string' ? opt : opt.label;
                return (
                  <div key={optValue} className="flex items-center space-x-2">
                    <RadioGroupItem value={optValue} id={`${field.id}-${optValue}`} />
                    <Label htmlFor={`${field.id}-${optValue}`} className="font-normal">{optLabel}</Label>
                  </div>
                );
              })}
            </RadioGroup>
          </div>
        );

      case 'checkbox':
        return (
          <div key={field.id} className="space-y-2">
            <Label>
              {field.label}
              {field.required && <span className="text-destructive ml-1">*</span>}
            </Label>
            <div className="space-y-2">
              {field.options?.map(opt => {
                const optValue = typeof opt === 'string' ? opt : opt.value;
                const optLabel = typeof opt === 'string' ? opt : opt.label;
                const checked = Array.isArray(value) ? value.includes(optValue) : false;
                return (
                  <div key={optValue} className="flex items-center space-x-2">
                    <Checkbox
                      id={`${field.id}-${optValue}`}
                      checked={checked}
                      onCheckedChange={(c) => {
                        const current = Array.isArray(value) ? value : [];
                        if (c) {
                          handleFieldChange(field.id, [...current, optValue]);
                        } else {
                          handleFieldChange(field.id, current.filter(v => v !== optValue));
                        }
                      }}
                    />
                    <Label htmlFor={`${field.id}-${optValue}`} className="font-normal">{optLabel}</Label>
                  </div>
                );
              })}
            </div>
          </div>
        );

      case 'instructions':
        return (
          <div key={field.id} className="space-y-2 rounded-md bg-muted/40 p-4">
            {field.label && <h3 className="font-semibold">{field.label}</h3>}
            <RichInstructions text={field.content ?? ''} />
          </div>
        );

      case 'file':
        return (
          <div key={field.id} className="space-y-2">
            <Label htmlFor={field.id}>
              {field.label}
              {field.required && <span className="text-destructive ml-1">*</span>}
            </Label>
            <Input
              id={field.id}
              type="file"
              accept={allowedFileTypes(field).map(type => `.${type}`).join(',')}
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) uploadFile(field, file);
              }}
            />
            {uploadingFields.includes(field.id) && (
              <p className="text-sm text-muted-foreground flex items-center gap-2" role="status">
                <Loader2 className="h-4 w-4 animate-spin" />
                Uploading...
              </p>
            )}
            {isUploadedFile(value) && <p className="text-sm">Uploaded: {value.name}</p>}
            {field.helpText && (
              <p className="text-sm text-muted-foreground">{field.helpText}</p>
            )}
          </div>
        );

      default:
        return null;
    }
  };

  const handleNext = () => {
    if (uploadingFields.length > 0) {
      toast.error('Please wait for your file to finish uploading.');
      return;
    }
    if (currentStep === 0) {
      // Validate contact info
      if (!applicantInfo.name || !applicantInfo.email) {
        toast.error('Please fill in your name and email');
        return;
      }
      if (contactFields) {
        const inputs = steps[0].fields.map(field => document.getElementById(field.id));
        if (inputs.some(input => input instanceof HTMLInputElement && !input.reportValidity())) return;
      }
      if (contactStep.phoneRequired && !applicantInfo.phone.trim()) {
        toast.error(`Please fill in: ${contactStep.phoneLabel || 'Phone Number'}`);
        return;
      }
    }
    setCurrentStep(prev => Math.min(prev + 1, steps.length - 1));
  };

  const handleBack = () => {
    setCurrentStep(prev => Math.max(prev - 1, 0));
  };

  const handleSubmit = () => {
    if (uploadingFields.length > 0) {
      toast.error('Please wait for your file to finish uploading.');
      return;
    }
    // Validate required fields
    const currentFields = steps[currentStep]?.fields || [];
    for (const field of currentFields) {
      if (field.required && !formData[field.id]) {
        toast.error(`Please fill in: ${field.label}`);
        return;
      }
    }

    submitMutation.mutate({
      programSlug: slug || '',
      formData: withoutHiddenAnswers(fields, formData),
      applicantName: applicantInfo.name,
      applicantEmail: applicantInfo.email,
      applicantPhone: applicantInfo.phone || undefined,
      organizationName: applicantInfo.organization || undefined,
      draftToken: draftToken ?? undefined,
    });
  };

  const saveForLater = () => {
    if (uploadingFields.length > 0) {
      toast.error('Please wait for your file to finish uploading.');
      return;
    }
    if (!applicantInfo.name.trim() || !applicantInfo.email.trim()) {
      setCurrentStep(0);
      toast.error('Please enter your name and email so we can save your application.');
      return;
    }
    saveDraftMutation.mutate({
      programSlug: slug || '',
      token: draftToken ?? undefined,
      applicantName: applicantInfo.name,
      applicantEmail: applicantInfo.email,
      applicantPhone: applicantInfo.phone || undefined,
      organizationName: applicantInfo.organization || undefined,
      formData: withoutHiddenAnswers(fields, formData),
      currentStep: currentStep + draftStepOffset,
    });
  };

  const saveAndReturnEnabled = program.status === 'open' && !!program.settings?.saveAndReturnEnabled;

  const isStandardContactStep = currentStep === 0 && !contactFields;
  const isLastStep = currentStep === steps.length - 1;

  return (
    <div className="min-h-screen bg-gradient-to-b from-blue-50 to-white">
      {/* Header */}
      <header className="border-b bg-white/80 backdrop-blur-sm sticky top-0 z-10">
        <div className="container py-3 sm:py-4 px-4">
          <div className="flex items-center gap-2 sm:gap-3">
            <ClipboardList className="h-6 w-6 sm:h-8 sm:w-8 text-primary" />
            <div>
              <h1 className="text-lg sm:text-xl font-bold text-foreground">FMWF Chamber</h1>
              <p className="text-xs text-muted-foreground">Application Portal</p>
            </div>
          </div>
        </div>
      </header>

      <main className="container py-6 sm:py-8 px-4 max-w-2xl">
        {program.status === 'draft' && (
          <p className="mb-4 rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900" role="status">
            Draft preview for staff. This form is hidden from the public and cannot accept submissions or uploads.
          </p>
        )}

        {saveAndReturnEnabled && (
          <p className="mb-4 rounded-md border border-blue-200 bg-blue-50 p-3 text-sm text-blue-900">
            You can start your application, save it and come back to finish it later. Use <strong>Save and Return Later</strong> at
            the bottom of any page to get a private link to your application.
          </p>
        )}

        {/* Program Info */}
        <div className="mb-6 sm:mb-8 text-center">
          <h2 className="text-xl sm:text-3xl font-bold mb-2">{program.name}</h2>
          {program.description && (
            <p className="text-sm sm:text-base text-muted-foreground whitespace-pre-line text-left sm:text-center">{program.description}</p>
          )}
        </div>

        {/* Progress */}
        <div className="mb-6 sm:mb-8">
          <div className="flex justify-between mb-2 gap-1">
            {steps.map((step, idx) => (
              <div
                key={idx}
                className={`flex-1 text-center text-xs sm:text-sm truncate px-1 ${
                  idx <= currentStep ? 'text-primary font-medium' : 'text-muted-foreground'
                }`}
              >
                <span className="hidden sm:inline">{step.title}</span>
                <span className="sm:hidden">{idx + 1}</span>
              </div>
            ))}
          </div>
          <div className="h-2 bg-muted rounded-full overflow-hidden">
            <div
              className="h-full bg-primary transition-all duration-300"
              style={{ width: `${((currentStep + 1) / steps.length) * 100}%` }}
            />
          </div>
          <p className="text-xs text-muted-foreground text-center mt-2 sm:hidden">
            Step {currentStep + 1} of {steps.length}: {steps[currentStep]?.title}
          </p>
        </div>

        {/* Form */}
        <Card>
          <CardHeader>
            {!isStandardContactStep && <CardTitle>{steps[currentStep]?.title}</CardTitle>}
            <CardDescription>
              {isStandardContactStep
                ? contactStep.description || 'Please provide your contact information'
                : 'Fill out the following questions'}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-6">
            {isStandardContactStep ? (
              // Contact Information Step
              <>
                <div className="space-y-2">
                  <Label htmlFor="name">{contactStep.nameLabel || 'Full Name'} <span className="text-destructive">*</span></Label>
                  <Input
                    id="name"
                    placeholder="John Smith"
                    value={applicantInfo.name}
                    onChange={(e) => setApplicantInfo({ ...applicantInfo, name: e.target.value })}
                    required
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="email">{contactStep.emailLabel || 'Email Address'} <span className="text-destructive">*</span></Label>
                  <Input
                    id="email"
                    type="email"
                    placeholder="john@example.com"
                    value={applicantInfo.email}
                    onChange={(e) => setApplicantInfo({ ...applicantInfo, email: e.target.value })}
                    required
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="phone">
                    {contactStep.phoneLabel || 'Phone Number'}
                    {contactStep.phoneRequired && <span className="text-destructive ml-1">*</span>}
                  </Label>
                  <Input
                    id="phone"
                    type="tel"
                    placeholder="(701) 555-1234"
                    value={applicantInfo.phone}
                    onChange={(e) => setApplicantInfo({ ...applicantInfo, phone: e.target.value })}
                  />
                </div>
                {!contactStep.hideOrganization && (
                  <div className="space-y-2">
                    <Label htmlFor="organization">Organization / Company</Label>
                    <Input
                      id="organization"
                      placeholder="Your company name"
                      value={applicantInfo.organization}
                      onChange={(e) => setApplicantInfo({ ...applicantInfo, organization: e.target.value })}
                    />
                  </div>
                )}
              </>
            ) : (
              // Dynamic Form Fields
              steps[currentStep]?.fields.map(field => renderField(field))
            )}

            {/* If no fields in current step (after contact), show placeholder */}
            {currentStep > 0 && steps[currentStep]?.fields.length === 0 && (
              <div className="text-center py-8 text-muted-foreground">
                <p>No additional questions for this section.</p>
                <p className="text-sm mt-2">Click submit to complete your application.</p>
              </div>
            )}

          </CardContent>
        </Card>

        {/* Navigation */}
        <div className="flex justify-between mt-6">
          <Button
            variant="outline"
            onClick={handleBack}
            disabled={currentStep === 0}
          >
            <ArrowLeft className="h-4 w-4 mr-2" />
            Back
          </Button>
          
          {saveAndReturnEnabled && (
            <Button variant="outline" onClick={saveForLater} disabled={saveDraftMutation.isPending}>
              {saveDraftMutation.isPending ? (
                <Loader2 className="h-4 w-4 mr-2 animate-spin" />
              ) : (
                <Bookmark className="h-4 w-4 mr-2" />
              )}
              Save and Return Later
            </Button>
          )}

          {isLastStep ? (
            <Button onClick={handleSubmit} disabled={submitMutation.isPending}>
              {submitMutation.isPending ? (
                <>
                  <Loader2 className="h-4 w-4 mr-2 animate-spin" />
                  Submitting...
                </>
              ) : (
                <>
                  <Send className="h-4 w-4 mr-2" />
                  Submit Application
                </>
              )}
            </Button>
          ) : (
            <Button onClick={handleNext}>
              Next
              <ArrowRight className="h-4 w-4 ml-2" />
            </Button>
          )}
        </div>
      </main>

      <Dialog open={savedLink !== null} onOpenChange={(open) => !open && setSavedLink(null)}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Your application is saved</DialogTitle>
            <DialogDescription>
              Use this private link to come back and finish. Your application is not submitted until you click Submit on the last page.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <Input readOnly value={savedLink?.link ?? ''} aria-label="Your private link" onFocus={(e) => e.target.select()} />
            <p className="text-sm text-muted-foreground">
              {savedLink?.emailed
                ? `We also emailed this link to ${applicantInfo.email}.`
                : 'Copy this link and keep it somewhere safe. Anyone with the link can open and edit your saved application.'}
            </p>
          </div>
          <DialogFooter className="flex-col sm:flex-row gap-2">
            <Button
              variant="outline"
              onClick={() => {
                navigator.clipboard.writeText(savedLink?.link ?? '');
                toast.success('Link copied');
              }}
            >
              <Copy className="h-4 w-4 mr-2" />
              Copy Link
            </Button>
            <Button onClick={() => setSavedLink(null)}>Keep Working</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

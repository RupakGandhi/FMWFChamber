// Default templates
export const defaultTemplates = {
  confirmation: {
    subject: "Application Received - {{program_name}}",
    body: `Dear {{applicant_name}},

Thank you for submitting your application to {{program_name}}!

Your application has been received and assigned confirmation number: {{application_number}}

You can check the status of your application at any time using this confirmation number.

We will review your application and notify you of any updates.

Best regards,
FMWF Chamber of Commerce`
  },
  reviewerAssignment: {
    subject: "New Review Assignment - {{program_name}}",
    body: `Dear {{reviewer_name}},

You have been assigned new applications to review for {{program_name}}.

Please click the link below to access your reviewer portal and complete your reviews:
{{reviewer_link}}

Number of pending reviews: {{pending_count}}

Thank you for your time and dedication to this process.

Best regards,
FMWF Chamber of Commerce`
  },
  statusUpdate: {
    subject: "Application Status Update - {{program_name}}",
    body: `Dear {{applicant_name}},

We are writing to inform you that your application status for {{program_name}} has been updated.

Application Number: {{application_number}}
New Status: {{application_status}}

{{participant_form_link}}

If you have any questions, please don't hesitate to contact us.

Best regards,
FMWF Chamber of Commerce`
  },
  reviewerReminder: {
    subject: "Reminder: Pending Reviews - {{program_name}}",
    body: `Dear {{reviewer_name}},

This is a friendly reminder that you have pending application reviews for {{program_name}}.

Number of pending reviews: {{pending_count}}

Please click the link below to access your reviewer portal:
{{reviewer_link}}

Thank you for your continued support.

Best regards,
FMWF Chamber of Commerce`
  }
};

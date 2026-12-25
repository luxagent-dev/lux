/*
 * The look of every sign-in and account form, as classes from this page's
 * tokens. Lux's own forms, the card shown while Clerk loads, and Clerk's
 * components all read it, so nothing changes between them. It has no imports,
 * so server and browser components can both use it.
 */

const control =
  "h-12 w-full rounded-[0.5rem] font-ui text-[16px] leading-6 lg:h-11 lg:text-[max(0.9375rem,13px)]";
const button = `${control} flex cursor-pointer items-center justify-center gap-2 border px-4 font-medium transition duration-200 active:scale-[0.98] disabled:cursor-default disabled:active:scale-100`;
const small = "font-ui text-[max(0.875rem,13px)] leading-5";
/** A link inside a sentence, as in the console. */
const link =
  "cursor-pointer rounded-[0.25rem] font-medium text-[#ededeb] underline decoration-white/25 underline-offset-[0.1875rem] transition-colors hover:text-white hover:decoration-white/80";

/** The same, for the links in a line of text. */
const links =
  "[&_a]:rounded-[0.25rem] [&_a]:font-medium [&_a]:text-[#ededeb] [&_a]:underline [&_a]:decoration-white/25 [&_a]:underline-offset-[0.1875rem] [&_a]:transition-colors [&_a:hover]:text-white [&_a:hover]:decoration-white/80";

export const look = {
  title: "serif text-[2.25rem] leading-[1.1] text-ink lg:text-[2.5rem]",
  subtitle: `mt-3 ${small} text-[#a4a4a2]`,
  /** Space under the heading that is always there, so an error moves nothing. */
  message: "flex min-h-16 items-center py-3",
  error: `${small} text-danger`,
  strong: `${button} border-transparent bg-cream text-[#141414] hover:bg-white disabled:opacity-60 disabled:hover:bg-cream`,
  quiet: `${button} border-white/[0.1] bg-white/[0.04] text-[#ededeb] hover:border-white/[0.22] hover:text-white`,
  divider: `my-6 flex items-center gap-3 ${small} text-[#858585] before:h-px before:flex-1 before:bg-line before:content-[''] after:h-px after:flex-1 after:bg-line after:content-['']`,
  /** One field with room for a line about it underneath. */
  field: "min-h-[6.625rem] lg:min-h-[6.25rem]",
  label: `mb-2 block ${small} font-medium text-[#c4c4c2]`,
  input: `account-field ${control} border border-white/[0.1] bg-white/[0.04] px-3 text-ink outline-none transition-colors duration-200 hover:border-white/[0.22] aria-invalid:border-danger`,
  footer: `mt-6 ${small} text-[#a4a4a2] ${links}`,
  /** Text in place of a form. */
  note: `mt-4 ${small} text-[#a4a4a2] ${links}`,
  noteError: `mt-4 ${small} text-danger`,
  notice: `mb-8 rounded-[0.75rem] border border-line-strong bg-card px-4 py-3 ${small} text-[#a4a4a2]`,
  noticeTitle: "font-medium text-[#ededeb]",
  failed: "font-ui text-[1.0625rem] font-medium leading-6 text-[#ededeb]",
  failedText: `mt-1 ${small} text-[#a4a4a2]`,
  actions: "mt-6 grid gap-3 sm:grid-cols-2",
  /** The colors of the bars that stand in for unknown text. */
  pending: "[--placeholder:#1d1d1d] [--placeholder-sheen:#262626]",
};

/** Clerk's parts by name. `.landing` puts these above Clerk's own styles. */
export const clerkLook = {
  rootBox: "w-full",
  cardBox:
    "block w-full max-w-none overflow-visible rounded-none border-0 bg-transparent shadow-none",
  card: "relative flex flex-col gap-0 overflow-visible rounded-none border-0 bg-transparent p-0 text-left shadow-none",
  header: "block text-left",
  headerTitle: `block text-left ${look.title}`,
  headerSubtitle: `block text-left ${look.subtitle} empty:hidden`,
  main: "mt-16 flex flex-col gap-0 [.cl-alert+&]:mt-0",
  alert: `m-0 rounded-none border-0 bg-transparent px-0 shadow-none ${look.message}`,
  alertText: `text-left ${look.error}`,
  socialButtons: "flex flex-col gap-3",
  socialButtonsBlockButton: look.quiet,
  socialButtonsBlockButtonText: "font-medium text-inherit",
  dividerRow: look.divider,
  dividerLine: "hidden",
  dividerText: `${small} text-[#858585]`,
  form: "flex flex-col gap-0",
  formFieldLabel: look.label,
  formFieldInput: look.input,
  formFieldInputGroup: "border-0 bg-transparent shadow-none",
  formFieldErrorText: `mt-1.5 ${look.error}`,
  formFieldInfoText: `mt-1.5 ${small} text-[#a4a4a2]`,
  formFieldSuccessText: `mt-1.5 ${small} text-success`,
  formFieldWarningText: `mt-1.5 ${small} text-warning`,
  formFieldAction: link,
  formButtonPrimary: `${look.strong} shadow-none before:hidden after:hidden`,
  buttonArrowIcon: "hidden",
  footer: "m-0 block bg-none bg-transparent p-0 text-left",
  footerAction: `m-0 flex justify-start gap-1 p-0 ${look.footer}`,
  footerActionText: `${small} text-[#a4a4a2]`,
  footerActionLink: `${small} ${link}`,
};

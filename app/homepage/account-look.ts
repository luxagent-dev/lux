/*
 * The look of every sign-in and account form, as classes from this page's
 * tokens. Lux's own forms, the card shown while Clerk loads, and Clerk's
 * components all read it, so nothing changes between them. The controls follow
 * Arc's button, form field, password field, code entry and alert (arc/). It has no imports,
 * so server and browser components can both use it.
 */

const control =
  "w-full rounded-[0.5rem] font-ui text-[max(1rem,16px)] leading-[max(1.5rem,1.25em)] lg:text-[max(0.9375rem,13px)]";
const button = `${control} min-h-12 lg:min-h-11 flex cursor-pointer items-center justify-center gap-2 border px-4 font-medium transition duration-200 active:scale-[0.98] disabled:cursor-default disabled:active:scale-100`;
const small = "font-ui text-[max(0.875rem,13px)] leading-5";
const label = `block ${small} font-medium text-[#c4c4c2]`;
const divider = `flex items-center gap-3 ${small} text-[#858585] before:h-px before:flex-1 before:bg-line before:content-[''] after:h-px after:flex-1 after:bg-line after:content-['']`;
/** A link inside a sentence, as in the console. */
const link =
  "cursor-pointer rounded-[0.25rem] font-medium text-[#ededeb] underline decoration-white/25 underline-offset-[0.1875rem] transition-colors hover:text-white hover:decoration-white/80";

/** The same, for the links in a line of text. */
const links =
  "[&_a]:rounded-[0.25rem] [&_a]:font-medium [&_a]:text-[#ededeb] [&_a]:underline [&_a]:decoration-white/25 [&_a]:underline-offset-[0.1875rem] [&_a]:transition-colors [&_a:hover]:text-white [&_a:hover]:decoration-white/80";

/** Stands beside a button's label while it works. */
export const spinner =
  "spin size-4 rounded-full border-2 border-solid border-current border-r-transparent";

const input = `account-field ${control} h-12 lg:h-11 max-h-none border border-white/[0.1] bg-white/[0.04] px-3 text-ink shadow-none outline-none transition-colors duration-200 focus:shadow-none! hover:border-white/[0.22] aria-invalid:border-danger`;

export const look = {
  scripted: "[@media(scripting:none)]:hidden",
  title: "serif text-[2.25rem] leading-[1.1] text-ink lg:text-[2.5rem]",
  /** For a title that can hold a name or an address. */
  anyLength: "text-balance [overflow-wrap:anywhere]",
  /** The logo of the service a question is about, above it. */
  mark: "mb-5 size-8 text-ink",
  subtitle: `mt-3 [overflow-wrap:anywhere] ${small} text-[#a4a4a2]`,
  /** Space under the heading that is always there, so an error moves nothing. */
  message: "flex min-h-16 items-center py-3",
  error: `flex items-start gap-2 ${small} text-danger [&>svg]:mt-0.5 [&>svg]:shrink-0`,
  strong: `${button} border-transparent bg-cream text-[#141414] hover:bg-white disabled:opacity-60 disabled:hover:bg-cream`,
  quiet: `${button} border-white/[0.1] bg-white/[0.04] text-[#ededeb] hover:border-white/[0.22] hover:text-white`,
  divider: `my-6 ${divider}`,
  /** One field with room for a line about it underneath. */
  field: "min-h-[7rem] lg:min-h-[6.75rem]",
  label: `pb-2 ${label}`,
  input,
  /** A list to pick from. The browser draws its options, on a dark menu. */
  choice: `${input} cursor-pointer appearance-none truncate pr-10 scheme-dark`,
  /** Who or what a question is about, and the facts under it. */
  subject:
    "mt-5 font-ui text-[1rem] font-medium leading-6 text-[#ededeb] [overflow-wrap:anywhere]",
  fact: `${small} text-[#a4a4a2]`,
  /** A password field, and the button inside it that shows what was typed. */
  passwordShell: "relative [&>input]:pr-11",
  reveal:
    "absolute right-1 top-1/2 flex size-10 -translate-y-1/2 cursor-pointer items-center justify-center rounded-[0.4375rem] text-[#a4a4a2] transition-colors hover:text-white lg:size-9",
  clerkFooterSpace: "mt-5 h-5",
  footer: `mt-6 ${small} text-[#a4a4a2] ${links}`,
  /** A button on its own, under text. */
  action: "mt-8 [form+&]:mt-3",
  /** Text in place of a form. */
  note: `mt-4 ${small} text-[#a4a4a2] ${links}`,
  noteError: `mt-4 flex items-start gap-2 ${small} text-danger [&>svg]:mt-0.5 [&>svg]:shrink-0`,
  notice: `mb-8 rounded-[0.75rem] border border-line-strong bg-card px-4 py-3 flex items-start gap-3 ${small} text-[#a4a4a2] [&>svg]:mt-0.5 [&>svg]:shrink-0`,
  noticeTitle: "font-medium text-[#ededeb]",
  /** Stands in for text that is not known yet. */
  longBar: "block h-2 w-36 rounded-[0.25rem] bg-[#262626]",
  shortBar: "block h-2 w-16 rounded-[0.25rem] bg-[#262626]",
};

// Both the provider and the email-code buttons can take several lines.
const methodButton = `${look.quiet} account-method h-auto`;
const methodLabel =
  "whitespace-normal wrap-anywhere text-[length:inherit] font-medium leading-[inherit] text-inherit";

/** Clerk's parts by name. `.landing` puts these above Clerk's own styles. */
export const clerkLook = {
  rootBox: "w-full",
  cardBox:
    "block w-full max-w-none overflow-visible rounded-none border-0 bg-transparent shadow-none",
  card: "relative flex flex-col gap-0 overflow-visible rounded-none border-0 bg-transparent p-0 text-left shadow-none [&:has(.cl-alert)_.cl-main]:mt-0 [&_#clerk-captcha]:relative [&_#clerk-captcha]:top-3",
  header: "block text-left",
  headerTitle: `block wrap-anywhere text-left ${look.title}`,
  headerSubtitle: `block text-left ${look.subtitle} empty:hidden`,
  main: "mt-16 flex flex-col gap-6",
  alert: `m-0 rounded-none border-0 bg-transparent px-0 shadow-none ${look.message}`,
  alertText: `text-left ${small} text-danger`,
  socialButtons: "flex flex-col gap-3",
  socialButtonsBlockButton: `${methodButton} shadow-none`,
  socialButtonsBlockButtonText: methodLabel,
  dividerRow: divider,
  dividerLine: "hidden",
  dividerText: `${small} text-[#858585]`,
  form: "flex flex-col gap-0 [&>div]:gap-0",
  formFieldRow: `gap-0 ${look.field}`,
  formFieldRow__signOutOfOtherSessions: "mb-6 min-h-0!",
  formFieldInput__signOutOfOtherSessions:
    "mr-2 size-4! shrink-0 rounded-[0.25rem]! p-0! checked:border-cream checked:bg-cream",
  formFieldLabel: label,
  formFieldInput: look.input,
  formFieldInputGroup: "border-0 bg-transparent shadow-none [&_input]:pr-11",
  // Keep the eye in place and extend its hit area into the input's pr-11.
  formFieldInputShowPasswordButton:
    "w-10 justify-end pr-1 text-[#a4a4a2] hover:text-white lg:w-9",
  formFieldErrorText: `mt-1.5 ${small} text-danger`,
  formFieldInfoText: `mt-1.5 ${small} text-[#a4a4a2]`,
  formFieldSuccessText: `mt-1.5 ${small} text-success`,
  formFieldWarningText: `mt-1.5 ${small} text-warning`,
  formFieldAction: `${small} ${link}`,
  backLink: `${small} ${link}`,
  formButtonPrimary: `${look.strong} shadow-none! before:hidden after:hidden`,
  spinner,
  identityPreview:
    "m-0 mt-2 flex justify-start gap-2 border-0 bg-transparent p-0",
  identityPreviewText: `${small} text-[#ededeb]`,
  otpCodeField:
    "flex min-h-[5.25rem] w-full flex-col items-stretch self-stretch gap-0 lg:min-h-[5rem] [&>div]:justify-start",
  otpCodeFieldErrorText: `mt-1.5 ${small} text-danger`,
  otpCodeFieldSuccessText: `mt-1.5 ${small} text-success`,
  otpCodeFieldInputs: "flex justify-start gap-2",
  otpCodeFieldInput:
    "size-12 max-h-none rounded-[0.5rem] border border-white/[0.1] bg-white/[0.04] font-ui text-[1.0625rem] text-ink lg:size-11 shadow-none! data-[feedback=error]:border-danger data-[focus-within=true]:outline-2 data-[focus-within=true]:outline-accent data-[focus-within=true]:-outline-offset-1",
  formResendCodeLink: `min-h-0 w-auto justify-start self-start p-0 ${small} text-[#a4a4a2] hover:text-white disabled:text-[#858585] disabled:opacity-100!`,
  alternativeMethodsBlockButton: `${methodButton} shadow-none! before:hidden after:hidden`,
  alternativeMethodsBlockButtonText: methodLabel,
  buttonArrowIcon: "hidden",
  footer: "m-0 block bg-none bg-transparent p-0 text-left",
  footerAction: `m-0 flex justify-start gap-1 p-0 ${look.footer}`,
  /** Its help page only repeats the Support link under the form. */
  footerAction__havingTrouble: "hidden",
  footerItem:
    "m-0 mt-5 flex justify-start border-0 p-0 [&_div]:justify-start [&_p]:text-[max(0.75rem,12px)]",
  footerActionText: `${small} text-[#a4a4a2]`,
  footerActionLink: `${small} ${link}`,
};

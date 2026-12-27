// The way back from a finding that a search led to. Apart from
// search-address.ts, whose validator must stay out of the first load.
let last = "#search";
export const lastSearchHref = () => last;
export const rememberSearch = (href: string) => {
  last = href;
};

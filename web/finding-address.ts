// Every address of a finding page inside the app is made and recognized here.
export const findingRoute = (id: string) => `finding/${id}`;
export const findingHref = (id: string) => `#${findingRoute(id)}`;
export const isFindingAddress = (url: string) => url.includes("#finding/");

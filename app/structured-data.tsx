import { sharePicture } from "./share-metadata.ts";
import { siteOrigin } from "./site-origin.ts";
import type { Post } from "./blog.ts";

// What search engines read about a page. The same words as on it, never more.

const home = `${siteOrigin}/`;
/** Who makes Lux. The homepage says more about it, under this name. */
export const maker = {
  "@type": "Organization",
  "@id": `${home}#organization`,
  name: "Lux",
  url: home,
  logo: `${siteOrigin}/brand/lux-avatar.png`,
};

/** A post, from the fields the page itself shows. */
export function postData(post: Post) {
  const url = `${siteOrigin}/blog/${post.slug}`;
  return {
    "@context": "https://schema.org",
    "@type": "BlogPosting",
    "@id": `${url}#post`,
    mainEntityOfPage: url,
    url,
    headline: post.title,
    description: post.description,
    articleSection: post.topic,
    datePublished: post.date,
    dateModified: post.updated ?? post.date,
    author: { "@type": "Person", name: post.author },
    publisher: maker,
    image: siteOrigin + (post.share ?? sharePicture).url,
  };
}

/** The list of posts at /blog. */
export const blogData = (description: string, posts: Post[]) => ({
  "@context": "https://schema.org",
  "@type": "Blog",
  "@id": `${siteOrigin}/blog#blog`,
  url: `${siteOrigin}/blog`,
  name: "Lux blog",
  description,
  publisher: maker,
  blogPost: posts.map((post) => {
    const { "@context": _, ...data } = postData(post);
    return data;
  }),
});

export function StructuredData({ data }: { data: object }) {
  // A "<" could end the script early. Its escape means the same in JSON.
  const text = JSON.stringify(data).replaceAll("<", "\\u003c");
  return (
    <script
      type="application/ld+json"
      dangerouslySetInnerHTML={{ __html: text }}
    />
  );
}

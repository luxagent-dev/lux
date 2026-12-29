import { about, blogMetadata, readPosts } from "../../blog";
import { PostList } from "../../homepage/blog/post-list";
import { blogData, StructuredData } from "../../structured-data";

export const metadata = blogMetadata();

export default function Blog() {
  const posts = readPosts();
  return (
    <>
      <StructuredData data={blogData(about, posts)} />
      <PostList posts={posts} />
    </>
  );
}

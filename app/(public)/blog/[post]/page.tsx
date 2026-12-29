import { blogMetadata, readPost, readPosts } from "../../../blog";
import { PostPage } from "../../../homepage/blog/post-page";
import { postData, StructuredData } from "../../../structured-data";

export const dynamicParams = false;
export const generateStaticParams = () =>
  readPosts().map(({ slug }) => ({ post: slug }));

type PageProps = { params: Promise<{ post: string }> };
export const generateMetadata = async ({ params }: PageProps) =>
  blogMetadata({ post: readPost((await params).post) });
export default async function Page({ params }: PageProps) {
  const post = readPost((await params).post);
  return (
    <>
      <StructuredData data={postData(post)} />
      <PostPage post={post} />
    </>
  );
}

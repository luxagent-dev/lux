import { blogMetadata, readPosts, readTopics } from "../../../../blog";
import { PostList } from "../../../../homepage/blog/post-list";

export const dynamicParams = false;
export const generateStaticParams = () =>
  readTopics().map(({ slug }) => ({ topic: slug }));

type PageProps = { params: Promise<{ topic: string }> };
const find = async ({ params }: PageProps, posts = readPosts()) => {
  const { topic } = await params;
  return readTopics(posts).find(({ slug }) => slug === topic)!;
};
export const generateMetadata = async (props: PageProps) =>
  blogMetadata({ topic: await find(props) });
export default async function Page(props: PageProps) {
  const posts = readPosts();
  const { name } = await find(props, posts);
  return (
    <PostList
      topic={name}
      posts={posts.filter(({ topic }) => topic === name)}
    />
  );
}

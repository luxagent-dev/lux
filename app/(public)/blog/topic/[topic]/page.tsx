import { blogMetadata, readPosts, readTopics } from "../../../../blog";
import { PostList } from "../../../../homepage/blog/post-list";

export const dynamicParams = false;
export const generateStaticParams = () =>
  readTopics().map(({ slug }) => ({ topic: slug }));

type PageProps = { params: Promise<{ topic: string }> };
const find = async ({ params }: PageProps) => {
  const { topic } = await params;
  return readTopics().find(({ slug }) => slug === topic)!;
};
export const generateMetadata = async (props: PageProps) =>
  blogMetadata({ topic: await find(props) });
export default async function Page(props: PageProps) {
  const { name } = await find(props);
  return (
    <PostList
      topic={name}
      posts={readPosts().filter(({ topic }) => topic === name)}
    />
  );
}

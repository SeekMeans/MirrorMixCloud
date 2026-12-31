import type { ReactNode } from "react";
import { HelpEn } from "./HelpEn";
import { useLanguage } from "./i18n";
import { byServer } from "./platform";

function Topic({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="help-topic">
      <h3>{title}</h3>
      {children}
    </section>
  );
}

const STATUS_LINE = `"statusLine": {
  "type": "command",
  "command": "node \\"E:/Me/AIMiss/scripts/claude-statusline.mjs\\""
}`;

/** The same setting on a Mac: a POSIX path, and the settings file under the home folder rather than %USERPROFILE%. */
const STATUS_LINE_POSIX = `"statusLine": {
  "type": "command",
  "command": "node \\"/Users/me/MirrorMixCloud/scripts/claude-statusline.mjs\\""
}`;

/** The status line snippet and settings file for the computer MirrorMixCloud runs on. */
export function statusLineSetup(): { snippet: string; file: string } {
  return byServer(
    { snippet: STATUS_LINE, file: "%USERPROFILE%\\.claude\\settings.json" },
    { snippet: STATUS_LINE_POSIX, file: "~/.claude/settings.json" },
  );
}

/** How to use MirrorMixCloud, in the order someone meets the features, in the interface language. */
export function HelpContent() {
  return useLanguage() === "en" ? <HelpEn statusLine={statusLineSetup().snippet} /> : <HelpZh />;
}

function HelpZh() {
  return (
    <div className="help">
      <Topic title="AI 工具的命令行">
        <ul>
          <li>
            MirrorMixCloud 只通过<strong>命令行</strong>和 AI 工具说话。桌面版开着也没关系，它不会去写桌面版的窗口，而是用自己启动的命令行接着这条会话回复——所以手机上、锁屏时、人不在电脑前都照常能用。前提是每个工具的命令行在这台电脑上装好、并且登录过。
          </li>
          <li>
            <strong>Claude Code</strong>：<code>npm install -g @anthropic-ai/claude-code</code>，然后在终端运行{" "}
            <code>claude auth login</code>（或先运行 <code>claude</code> 再输入 <code>/login</code>），在打开的浏览器里登录。<code>claude auth status</code> 看当前账号。你要是在 Claude 桌面版里登录过，MirrorMixCloud 启动的 Claude 会借用那份登录，但命令行自己登录过更稳。
          </li>
          <li>
            <strong>Codex</strong>：<code>npm install -g @openai/codex</code>，然后运行 <code>codex login</code>，在浏览器里用 ChatGPT 账号登录；用 API key 的话{" "}
            <code>$env:OPENAI_API_KEY | codex login --with-api-key</code>。<code>codex login status</code> 看状态。
          </li>
          <li>
            <strong>Cursor</strong>：装上 Cursor 的 <code>cursor-agent</code> 命令行，在终端运行一次 <code>cursor-agent login</code> 登录。MirrorMixCloud 默认在{" "}
            <code>%LOCALAPPDATA%\cursor-agent</code> 找它，装在别处就把 <code>AIMISS_CURSOR_AGENT</code> 指过去。
          </li>
          <li>
            <strong>DeepSeek Harness</strong>：在 DSH 里登录一次，密钥存在 <code>~/.dsh/.credentials.yaml</code>，MirrorMixCloud 每次运行时读它；也可以给 MirrorMixCloud 设环境变量{" "}
            <code>DEEPSEEK_API_KEY</code>。
          </li>
          <li>
            <strong>Antigravity (AGY)</strong>：运行 <code>irm https://antigravity.google/cli/install.ps1 | iex</code> 安装 <code>agy</code> 命令行，然后在终端运行一次{" "}
            <code>agy</code> 完成登录。MirrorMixCloud 默认在 PATH 或 <code>%LOCALAPPDATA%\agy\bin</code> 找它，装在别处就把 <code>AIMISS_ANTIGRAVITY_CLI</code> 指过去。
          </li>
          <li>登录跟着这台电脑的 Windows 账号走，登一次就一直有效，MirrorMixCloud 重启也不用重登。左栏里灰掉的工具，就是没找到它的命令行。</li>
        </ul>
      </Topic>

      <Topic title="会话列表">
        <ul>
          <li>
            电脑上页面分三栏：最左边的窄栏是导航，中间是会话列表，右边是会话。手机上工具仍在列表顶部切换。
          </li>
          <li>
            左栏最上面是<strong>首页</strong>：所有 AI 工具里还在回复的会话，按工具分组。图标上的数字是会话数量，绿色表示有正在回复的。回复完成但你还没看的会话会留在这里，带一个绿色闪电；点开看过、再离开这个会话后，它才从这里移除。
          </li>
          <li>首页下面是 Claude、Codex、Cursor，点一个看这个工具的全部会话，按文件夹分组。没找到命令行的工具是灰的。</li>
          <li>
            在 Claude、Codex、Cursor 里<strong>置顶</strong>的会话，会列在这个工具列表最上面的“置顶”里。要置顶或取消，在原来的应用里操作，这里会自动跟着变。
          </li>
          <li>
            工具名字下面的细条是<strong>限额</strong>：绿色正常，橙色超过 80%，红色用完。鼠标放上去可以看到具体百分比和重置时间。
          </li>
        </ul>
      </Topic>

      <Topic title="接着聊、发消息">
        <ul>
          <li>点一条会话就能打开它。正在回复时也可以发送，消息会排进队列，等这一轮结束再发出去。</li>
          <li>
            在网页上新建的会话，右上角有垃圾桶，可以<strong>删除</strong>，确认后才会删。只在命令行用过的，记录文件会移到 Windows 回收站，可以还原；交给
            Claude、Codex 桌面版或 Cursor 的，只从这里的列表移除，原来的应用里还在。正在回复的会话要等它结束才能删。AI 工具里建的会话没有删除按钮，请在原来的应用里删。
          </li>
          <li>
            在输入框开头输入 <code>/</code> 会弹出<strong>斜杠命令</strong>：工具自带的命令（如 /compact、/model），加上你和项目里自定义的命令、技能。接着打字可以筛选，↑↓
            选择，回车或 Tab 填入，Esc 关闭；手机上直接点。填好后可以补上参数再发送。<code>/model</code> 会打开模型列表：Claude 和 Codex 会话都能在这里切换模型，Codex 还能选推理强度（切换时用 codex resume -m 重新接上会话，对话记录不变）。
          </li>
          <li>
            消息一律通过 MirrorMixCloud 自己启动的命令行发出去，桌面版开着与否都一样。所以锁屏、人不在电脑前、只有手机在手，都能照常发。
          </li>
          <li>
            一条会话在桌面版里也开着时，这里仍然可以接着聊，它们写的是同一份记录。两边同时发容易把记录搅乱，一次只在一边聊比较好；桌面版要重新点开这条会话，才看得到这边新加的内容。
          </li>
          <li>
            有个别会话会提示“正在另一个命令行里打开着”：那是你自己在某个终端里跑着同一条会话（比如 <code>claude --resume</code>）。在那边退出，这里就能接管。
          </li>
        </ul>
      </Topic>

      <Topic title="新建会话">
        <ul>
          <li>在某个工具的列表里，点文件夹右边的“+”。</li>
          <li>
            Claude 的新会话由 MirrorMixCloud 自己的 Claude 命令行建立，发出第一条消息时才真正落到记录里。它和桌面版用的是同一份记录目录，桌面版那边刷新后也能看到。
          </li>
          <li>
            Claude 或 Codex 第一次在一个文件夹里以命令行运行时，会先问<strong>是否信任这个文件夹</strong>。页面上会出现提示，点“信任并继续”即可，以后不会再问。
          </li>
          <li>Codex 的新会话发出第一条消息后才有正式的编号，页面会自动跟过去，不用管。</li>
          <li>
            Antigravity 的会话分两种。在这里点“+”新建的，走 <code>agy</code> 命令行，电脑<strong>锁屏时也能发</strong>。在 Antigravity
            桌面端里建的，<code>agy</code> 续不上，只能往桌面端窗口里输入，所以电脑锁屏时发不出去，解锁后才能发。要在手机上接着聊的对话，请在这里新建。
          </li>
        </ul>
      </Topic>

      <Topic title="命令行">
        <ul>
          <li>点会话标题旁边的命令行图标，在这个会话的文件夹里打开 cmd。</li>
          <li>
            面板顶部的 1、2、3 是多个命令行，点“+”再开一个，每个会话最多 8 个。当前标签上的 × 会结束这个命令行；面板右上角的 × 只是收起，命令行会在后台继续运行，回来时内容还在。
          </li>
          <li>“快捷命令”里可以存常用命令，点一下就执行。</li>
          <li>要一直运行的程序（比如 npm run dev），放到插件里的“服务管理”：它们独立于 MirrorMixCloud 运行，在那里启停。</li>
          <li>手机上在下面的输入框里打完整行再点“执行”，旁边有 Tab、↑、↓、Ctrl+C、Esc。</li>
          <li>MirrorMixCloud 重启后，命令行都会结束。</li>
        </ul>
      </Topic>

      <Topic title="插件">
        <ul>
          <li>“我的插件”里的“插件市场”中，每个插件是一张卡片；点“添加到我的插件”就加进来，再点一次移除。现在有“命令任务”“服务管理”“定时任务”“SSH 连接”“仓库管理”和“Skill 管理”，“命令任务”和“定时任务”默认已添加。</li>
          <li>“Skill 管理”给 AI 工具装 skill：“精选”里的开源 skill 不用联网，点工具名就装；“从 GitHub 安装”可以装别的公开仓库里的。装好后新开的会话能用，工作流的 AI 步骤里也能选。</li>
          <li>点最左侧栏底部的“插件”（三道杠上方）打开插件页：中间一栏是已添加的插件，点一个在右边打开，下次回来会停在上次用的插件。点“首页”或某个 AI 工具回到会话。手机上在底部的“插件”页。</li>
          <li>添加了哪些插件记在这台电脑上，手机和电脑看到的是同一份。</li>
        </ul>
      </Topic>

      <Topic title="SSH 连接（插件）">
        <ul>
          <li>
            在“主机库 → 主机”里新建主机：地址、端口、用户名，登录方式选密码、密钥、身份或 SSH Agent。也可以点“导入 ~/.ssh/config”，一次带进已有的主机和密钥。主机可以放进分组（能嵌套），加标签和颜色，顶部搜索名称、地址、用户和标签。
          </li>
          <li>
            点主机卡片就连接，上方多出一个终端标签；同一台主机可以开多个。关掉页面或换到手机，终端仍在 MirrorMixCloud 里运行，回来时接着显示。终端上方的“片段”把常用命令一键输入进去，“SFTP”打开这台主机的文件。
          </li>
          <li>
            第一次连接会显示服务器的<strong>主机密钥指纹</strong>，确认无误再点“信任并连接”。还没确认过的主机，卡片上名字旁边有一个盾牌问号图标。之后如果指纹变了，会红字提醒：可能是服务器重装了，也可能有人在中间冒充它。
          </li>
          <li>
            “钥匙串”里可以生成密钥（推荐 Ed25519）、导入已有私钥、复制公钥放到服务器的 ~/.ssh/authorized_keys。“身份”是一组用户名和密码（或密钥），多台主机可以共用。
          </li>
          <li>
            SFTP：点文件夹进入，路径栏回到上级，可以上传（也可以直接把文件拖进来）、下载、新建文件夹、重命名、改权限和删除。删除文件夹会连里面的内容一起删，不能恢复。
          </li>
          <li>{byServer(
            "密码、私钥和口令都加密保存在 %USERPROFILE%\\.mirrormixcloud\\ssh.json，只有这台电脑上你的 Windows 账户能解开，网页上也看不到它们。",
            "密码、私钥和口令都加密保存在 ~/.mirrormixcloud/ssh.json，密钥放在这台 Mac 的钥匙串里，网页上也看不到它们。",
          )}</li>
        </ul>
      </Topic>

      <Topic title="资源管理器">
        <ul>
          <li>点会话标题旁边的文件夹图标，浏览这个会话的文件夹：左边是文件树，右边是预览。中间的分隔线可以拖动调宽，双击恢复。</li>
          <li>
            点文件夹在原地展开或收起，点文件在右边预览；也可以用 ↑↓ 移动、→ 展开、← 收起。顶部可以刷新、全部折叠，输入框筛选已展开的文件。
          </li>
          <li>
            点文件就能预览：代码和文本带行号，Markdown 按排版显示，图片、PDF、音视频直接看。HTML 显示源码，点“当网页打开”在新标签页里运行它。其他文件可以下载。
          </li>
          <li>只能看这个会话文件夹里的东西，出不了这个文件夹。手机上点文件全屏预览，左上角返回列表。</li>
        </ul>
      </Topic>

      <Topic title="预览生成的网页">
        <ul>
          <li>点会话标题旁边的地球图标。第一次会先让你勾选这个项目要预览哪些 HTML 文件、哪些本地服务（比如 localhost:5173），可以只选一类，也可以都不选。</li>
          <li>选择按项目文件夹保存，同一文件夹下的会话共用，刷新页面或换设备都还在。想改就点右上角的“管理”。</li>
          <li>之后菜单里只显示选中的内容，点一下在新标签页打开；HTML 旁边的图片、样式、脚本也能加载，开发服务器改完代码会自动刷新。选中的服务没在运行时会显示“未运行”，启动后点“刷新”。</li>
          <li>输入框里可以直接填端口号，或 HTML 文件的完整路径。</li>
          <li>外网访问时，预览地址是“子域名-preview”，手机上也能看。AI 改了文件后，在预览页刷新即可。</li>
        </ul>
      </Topic>

      <Topic title="限额怎么来的">
        <ul>
          <li>
            <strong>Codex</strong>：Codex 每次回复后都会记下 5 小时限额，直接读取。
          </li>
          <li>
            <strong>Cursor</strong>：按月计费，显示<strong>本月额度</strong>用了多少，鼠标放上去能看到套餐、Auto 和 API 各用了多少，以及哪天重置。数据来自 Cursor
            命令行的 /usage，每 15 分钟读一次，需要先在电脑终端里运行一次 agent login。
          </li>
          <li>
            {byServer(
              <>
                <strong>Claude</strong>：显示 <strong>5 小时限额</strong>，从 Claude 桌面版的用量面板里读。打开这个面板会把 Claude
                窗口带到最前面，所以 MirrorMixCloud 只在锁屏时读（每分钟一次，读完马上关上）；你在电脑前时沿用上一次读到的数，超过 5 小时没读到就改显示周限额。想在电脑前也实时更新，可以用
                Claude
                的状态栏把数据交给 MirrorMixCloud（可选）：
              </>,
              <>
                <strong>Claude</strong>：显示 <strong>5 小时限额</strong>和<strong>本周限额</strong>，数据来自 Claude 命令行的状态栏（Mac
                上不读桌面版的用量面板）。需要设置一次：
              </>,
            )}
            <ol>
              <li>
                打开 <code>{statusLineSetup().file}</code>，在最外层的大括号里加上：
                <pre>{statusLineSetup().snippet}</pre>
                路径换成你电脑上 MirrorMixCloud 所在的位置；已经有 statusLine 的，替换掉它。
              </li>
              <li>之后在命令行里用 Claude（包括 MirrorMixCloud 启动的会话）时，5 小时限额会自动更新到这里。</li>
            </ol>
            Claude 桌面版里的会话不会运行状态栏，只用桌面版时这个数不会变。
          </li>
        </ul>
      </Topic>

      <Topic title="外网访问">
        <ul>
          <li>在“设置 → 通用设置 → 外网访问”里选接入方式：“负载”由负载服务器分配一台执行服务器（负载域名可以改），“直连”填某台执行服务器的域名。都不用填端口。</li>
          <li>填一个标识点申请。管理员在 OneMgr 里审核通过后自动绑定并连上，访问地址以页面显示的为准：审核通过后是 标识.执行服务器域名；“负载”方式在通过之前先按 标识.负载域名 显示。</li>
          <li>frpc 已随 MirrorMixCloud 内置（Windows 为 frpc.exe，macOS 为 frpc-darwin-arm64 / frpc-darwin-amd64），外网访问开启时会自动运行，无需下载或填写路径。</li>
          <li>开关下面设置访问密码。从外网打开时只需要输入这个密码；在这台电脑上打开不用登录。</li>
        </ul>
      </Topic>

      <Topic title="常见问题">
        <dl>
          <dt>消息发不出去</dt>
          <dd>先看输入框上方的提示。提示命令行没登录或启动失败时，按上面「AI 工具的命令行」一节处理；如果提示“这一轮还在进行”，等它结束或直接发送排队。</dd>
          <dt>会话打开后马上显示“进程已退出”</dt>
          <dd>红色提示里是程序最后的输出。常见原因是 CLI 没装好或者没登录，在电脑终端里运行一次 claude 或 codex 看看。</dd>
          <dt>预览打开是“需要从 MirrorMixCloud 打开”</dt>
          <dd>预览链接只能用一次，并且一分钟内有效。回到 MirrorMixCloud 再点一次地球图标。</dd>
          <dt>改了代码没生效</dt>
          <dd>
            用 npm run dev 启动时会自动生效：页面的改动直接刷新；服务端的改动会让 MirrorMixCloud 自动重启，这时已打开的命令行和接管的会话会结束。用 npm start
            启动的不会自动更新，要按 Ctrl+C 后重新启动。
          </dd>
        </dl>
      </Topic>
    </div>
  );
}

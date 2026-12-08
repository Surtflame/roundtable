# 沙箱里每段代码先经过这里（只读地挂在 /rt，见 roundtable/sandbox.py）：
# 把预先建好的 matplotlib 字体缓存拷进来（不然每次都要重新扫一遍字体，慢），再执行从标准输入读到的代码。
import os
import shutil
import sys
import traceback

os.makedirs("/tmp/mpl", exist_ok=True)
try:
    for _n in os.listdir("/rt-cache"):
        if _n.endswith(".json"):
            shutil.copyfile("/rt-cache/" + _n, "/tmp/mpl/" + _n)
except OSError:
    pass

# matplotlib 找字体粗细时的提醒（中文字体常见）对模型没用，只会挤占输出
import logging
logging.getLogger("matplotlib.font_manager").setLevel(logging.ERROR)

_src = sys.stdin.read()
sys.stdin = open(os.devnull)
sys.argv = ["main.py"]
sys.path.insert(0, "/work")
try:
    exec(compile(_src, "main.py", "exec"), {"__name__": "__main__", "__builtins__": __builtins__})
except SystemExit:
    raise
except BaseException:
    _t, _v, _tb = sys.exc_info()
    traceback.print_exception(_t, _v, _tb.tb_next)          # 报错里不要这个文件自己那一层
    sys.exit(1)
